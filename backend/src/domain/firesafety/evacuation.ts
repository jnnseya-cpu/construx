import { ConflictError, ForbiddenError, NotFoundError } from '../../core/errors.ts';
import { ulid } from '../../core/ids.ts';
import type { EngineContext } from '../../engines/context.ts';
import type { GoldenThreadLedger } from '../../goldenthread/ledger.ts';
import { createKey, destroyKey, hasKey, openSealed, seal, type SealedBody } from '../../identity/keyvault.ts';
import { invalid, isoDate, oneOf, optionalText, personOnly, text } from '../commercialrisk/common.ts';
import { buildingOf } from './buildings.ts';
import type { FireHousehold } from './information.ts';
import { ADVISORY_NOTICE } from './inventory.ts';
import { londonDate } from './predicates.ts';
import { commit, companyRecords, guard as areaGuard, now } from './record.ts';
import { addMonths, daysBetween } from './schedule.ts';

/**
 * Residents whose ability to evacuate is compromised (REP25 regulations 5 to 12).
 *
 * ## What is held, and what is not
 *
 * A **case** is one resident in one household, known by a reference the
 * Responsible Person chooses — their own housing reference, never a name. It
 * records what was done and when: how the resident was identified, the offer of
 * a person-centred fire risk assessment and the answer, who assessed and where
 * their report is kept, the measures considered and the decision on each, the
 * emergency evacuation statement or why none was agreed, the reviews, and the
 * resident's consent to tell the fire and rescue authority.
 *
 * It does not hold a diagnosis, a condition or the assessment itself. The
 * report stays where it was written; this record holds its reference. The one
 * descriptive field is the degree of assistance a resident consented to have
 * disclosed, in plain words.
 *
 * ## Who can see it
 *
 * That a resident has a case at all says something about their health. The
 * record is its own capability area, `FIRE_RESIDENTS`, held by the safety and
 * facilities functions and the owner; every read and write refuses an API key;
 * no generic reader, history feed, device cache or the assistant serves it; and
 * the register watch says nothing about it.
 *
 * ## Decisions stay with people
 *
 * A measure is decided by a person with approval rights, with reasons. Nothing
 * here refuses a measure because of its cost or bills a resident for it. An
 * evacuation statement is recorded as agreed only with the day a copy was given
 * to the resident, and where none was agreed that is recorded, never forged.
 *
 * ## Representatives (regulation 11)
 *
 * A representative acts for a resident only on a recognised basis — parental
 * responsibility, a registered lasting or enduring power of attorney, or a
 * Court of Protection deputy — verified by a person with approval rights against
 * evidence they name. Never assumed from a relationship. A request or a consent
 * made by a representative needs one verified.
 *
 * ## Consent and disclosure (regulation 10)
 *
 * Only what the resident consented to is disclosed: the flat, the floor, the
 * degree of assistance, and whether an evacuation statement exists. A
 * disclosure is prepared from the consent in force and sent by a person, by
 * electronic means or a hard copy in the secure information box, whichever the
 * authority chose. Withdrawing consent cancels any disclosure not yet sent; one
 * already sent stays on the record, and the screen says the authority should be
 * told. Refusal or withdrawal stops disclosure and nothing else.
 *
 * ## Reviews (regulation 9)
 *
 * Within twelve months of the first evacuation statement recorded (or of the
 * assessment, where none was agreed), and every twelve months after the last
 * review. An early review resets the clock.
 */

const IDENTIFIED_HOW = ['SELF_IDENTIFIED', 'REPRESENTATIVE', 'STAFF', 'OTHER'] as const;
const REPRESENTATIVE_BASES = ['PARENTAL_RESPONSIBILITY', 'LASTING_POWER_OF_ATTORNEY', 'ENDURING_POWER_OF_ATTORNEY', 'COURT_OF_PROTECTION_DEPUTY'] as const;
const OFFER_CHANNELS = ['IN_PERSON', 'LETTER', 'EMAIL', 'PHONE', 'ACCESSIBLE_FORMAT', 'OTHER'] as const;
const RESPONSES = ['ACCEPTED', 'DECLINED'] as const;
const PARTIES = ['RESIDENT', 'REPRESENTATIVE'] as const;
const MEASURE_DECISIONS = ['IMPLEMENT', 'NOT_REASONABLE'] as const;
const REVIEW_TRIGGERS = ['SCHEDULED', 'REASON_TO_AMEND', 'RESIDENT_REQUEST'] as const;
const DISCLOSABLE = ['FLAT', 'FLOOR', 'ASSISTANCE', 'STATEMENT_EXISTS'] as const;
type Disclosable = (typeof DISCLOSABLE)[number];
const DISCLOSURE_CHANNELS = ['ELECTRONIC', 'SECURE_INFORMATION_BOX'] as const;
const CLOSE_REASONS = ['MOVED_OUT', 'NO_LONGER_RELEVANT', 'RESIDENT_WITHDREW', 'OTHER'] as const;
const ERASURE_BASES = ['RESIDENT_REQUEST', 'RETENTION_ENDED', 'RECORDED_IN_ERROR', 'OTHER'] as const;

export const EVACUATION_VOCABULARY = {
  identifiedHow: IDENTIFIED_HOW,
  representativeBases: REPRESENTATIVE_BASES,
  offerChannels: OFFER_CHANNELS,
  responses: RESPONSES,
  parties: PARTIES,
  measureDecisions: MEASURE_DECISIONS,
  reviewTriggers: REVIEW_TRIGGERS,
  disclosable: DISCLOSABLE,
  disclosureChannels: DISCLOSURE_CHANNELS,
  closeReasons: CLOSE_REASONS,
  erasureBases: ERASURE_BASES,
} as const;

/** Internal reminder, not a legal date. */
const REVIEW_REMINDER_DAYS = 30;

export type EvacuationCase = {
  caseId: string;
  buildingId: string;
  householdId: string;
  flatReference: string;
  floor: string | null;
  /** The Responsible Person's own reference for the resident. Never a name. */
  residentReference: string;
  identifiedOn: string;
  identifiedHow: (typeof IDENTIFIED_HOW)[number];
  representative: { basis: (typeof REPRESENTATIVE_BASES)[number]; scope: string; evidenceReference: string; verifiedBy: string; verifiedOn: string } | null;
  offer: { offeredOn: string; channel: (typeof OFFER_CHANNELS)[number]; response: (typeof RESPONSES)[number] | null; respondedOn: string | null; respondedBy: (typeof PARTIES)[number] | null } | null;
  assessment: { assessedOn: string; assessorName: string; assessorCompetence: string; reportReference: string } | null;
  measures: Array<{
    measureId: string;
    description: string;
    decision: (typeof MEASURE_DECISIONS)[number] | null;
    reason: string | null;
    decidedBy: string | null;
    decidedOn: string | null;
    implementedOn: string | null;
  }>;
  statements: Array<{ outcome: 'AGREED' | 'NOT_AGREED'; on: string; copyGivenOn: string | null; documentReference: string | null; note: string | null; by: string }>;
  reviews: Array<{ reviewedOn: string; trigger: (typeof REVIEW_TRIGGERS)[number]; outcome: string; by: string }>;
  consents: Array<{
    consentId: string;
    givenOn: string;
    givenBy: (typeof PARTIES)[number];
    fields: Disclosable[];
    assistance: string | null;
    recipient: string;
    recordedBy: string;
    withdrawnOn: string | null;
    withdrawalNote: string | null;
  }>;
  disclosures: Array<{
    disclosureId: string;
    consentId: string;
    content: { flat?: string; floor?: string | null; assistance?: string; statementExists?: boolean };
    preparedBy: string;
    preparedOn: string;
    state: 'PREPARED' | 'SENT' | 'CANCELLED';
    sentOn: string | null;
    channel: (typeof DISCLOSURE_CHANNELS)[number] | null;
    recordedBy: string | null;
    cancelledReason: string | null;
  }>;
  closedOn: string | null;
  closeReason: string | null;
  recordedBy: string;
  recordedAt: string;
};

export type CaseStage = 'IDENTIFIED' | 'OFFERED' | 'DECLINED' | 'ACCEPTED' | 'ASSESSED' | 'STATEMENT_AGREED' | 'NO_STATEMENT_AGREED' | 'CLOSED';

export type CasePosition = {
  stage: CaseStage;
  reviewDueOn: string | null;
  reviewState: 'NOT_YET' | 'OVERDUE' | 'DUE_SOON' | 'IN_DATE';
  measuresUndecided: number;
  measuresToImplement: number;
  consent: 'NONE' | 'IN_FORCE' | 'WITHDRAWN';
  /** A disclosure was sent under a consent since withdrawn: the authority should be told. */
  sentUnderWithdrawnConsent: boolean;
};

export function casePosition(c: EvacuationCase, asOf: string): CasePosition {
  const agreed = c.statements.find((s) => s.outcome === 'AGREED');
  const latestStatement = c.statements.at(-1);
  const stage: CaseStage = c.closedOn
    ? 'CLOSED'
    : latestStatement
      ? latestStatement.outcome === 'AGREED'
        ? 'STATEMENT_AGREED'
        : 'NO_STATEMENT_AGREED'
      : c.assessment
        ? 'ASSESSED'
        : c.offer?.response === 'ACCEPTED'
          ? 'ACCEPTED'
          : c.offer?.response === 'DECLINED'
            ? 'DECLINED'
            : c.offer
              ? 'OFFERED'
              : 'IDENTIFIED';
  const anchor = agreed?.on ?? c.assessment?.assessedOn ?? null;
  const last = [anchor, ...c.reviews.map((r) => r.reviewedOn)].filter((d): d is string => d !== null).sort().at(-1) ?? null;
  const reviewDueOn = last ? addMonths(last, 12) : null;
  const reviewState = c.closedOn || !reviewDueOn ? 'NOT_YET' : reviewDueOn < asOf ? 'OVERDUE' : daysBetween(asOf, reviewDueOn) <= REVIEW_REMINDER_DAYS ? 'DUE_SOON' : 'IN_DATE';
  const latestConsent = c.consents.at(-1);
  const consent = !latestConsent ? 'NONE' : latestConsent.withdrawnOn ? 'WITHDRAWN' : 'IN_FORCE';
  const withdrawn = new Set(c.consents.filter((x) => x.withdrawnOn).map((x) => x.consentId));
  return {
    stage,
    reviewDueOn,
    reviewState,
    measuresUndecided: c.measures.filter((m) => m.decision === null).length,
    measuresToImplement: c.measures.filter((m) => m.decision === 'IMPLEMENT' && !m.implementedOn).length,
    consent,
    sentUnderWithdrawnConsent: c.disclosures.some((d) => d.state === 'SENT' && withdrawn.has(d.consentId)),
  };
}

// --- Access ------------------------------------------------------------------------------

function guard(ctx: EngineContext, code: 'R' | 'C' | 'U' | 'A', what: string): void {
  areaGuard(ctx, code, 'FIRE_RESIDENTS');
  personOnly(ctx, what);
}

function pastDate(value: unknown, field: string, today = londonDate()): string {
  const date = isoDate(value, field);
  if (date > today) invalid(field, 'This has to have happened: it cannot be in the future');
  return date;
}

// --- Sealed on the record, erasable by destroying the key ------------------------------
//
// A case is written to the chain only as ciphertext under a key of its own
// (`identity/keyvault.ts`). What stays readable without the key is what the
// record needs to know a case existed: its id, its building, the day it was
// closed, and, once erased, when, by whom and on what basis. Erasing destroys
// the key, so every earlier event of the case is unreadable from then on, and
// the chain still verifies.

export type CaseErasure = {
  erasedAt: string;
  erasedBy: string;
  basis: (typeof ERASURE_BASES)[number];
  /** The company's own reference for the request. Never a name. */
  reference: string;
  /** Events written before cases were sealed still hold this case in the clear. */
  plaintextHistory: boolean;
};

type StoredCase = { caseId: string; buildingId: string; closedOn: string | null; sealed?: SealedBody; erasure?: CaseErasure };

const keyOfCase = (tenantId: string, caseId: string) => `FireEvacuationCase/${tenantId}/${caseId}`;
const bindOf = (tenantId: string, caseId: string) => `${tenantId}/${caseId}`;

const storedOf = (ctx: EngineContext, buildingId: string) =>
  companyRecords<StoredCase & Partial<EvacuationCase>>(ctx, 'FireEvacuationCase').filter((c) => c.buildingId === buildingId);

function unseal(ctx: EngineContext, stored: StoredCase & Partial<EvacuationCase> & { version?: number }): EvacuationCase {
  if (stored.sealed) return openSealed<EvacuationCase>(keyOfCase(ctx.tenantId, stored.caseId), bindOf(ctx.tenantId, stored.caseId), stored.sealed);
  // Written before cases were sealed: the next write seals it.
  const { version: _version, ...legacy } = stored;
  return legacy as EvacuationCase;
}

const casesOf = (ctx: EngineContext, buildingId: string): EvacuationCase[] =>
  storedOf(ctx, buildingId)
    .filter((c) => !c.erasure)
    .map((c) => unseal(ctx, c));

function caseOf(ctx: EngineContext, buildingId: string, caseId: string): EvacuationCase {
  const stored = storedOf(ctx, buildingId).find((c) => c.caseId === caseId);
  if (!stored) throw new NotFoundError('No such case in this building');
  if (stored.erasure) throw new ConflictError(`This case was erased on ${stored.erasure.erasedAt.slice(0, 10)}`, 'FIRE_CASE_ERASED');
  return unseal(ctx, stored);
}

function open(c: EvacuationCase): void {
  if (c.closedOn) throw new ConflictError('This case is closed; its record is kept as it was', 'FIRE_CASE_CLOSED');
}

function save(ctx: EngineContext, { eventType }: { eventType: string }, c: EvacuationCase): EvacuationCase {
  const key = keyOfCase(ctx.tenantId, c.caseId);
  const created = !hasKey(key);
  if (created) createKey(key);
  const stored: StoredCase = { caseId: c.caseId, buildingId: c.buildingId, closedOn: c.closedOn, sealed: seal(key, bindOf(ctx.tenantId, c.caseId), c) };
  try {
    commit(ctx, { eventType, refType: 'FireEvacuationCase', refId: c.caseId, state: stored });
  } catch (error) {
    // A key made for a write that did not happen seals nothing.
    if (created) destroyKey(key);
    throw error;
  }
  return c;
}

function byRepresentative(c: EvacuationCase, party: string, field: string): void {
  if (party === 'REPRESENTATIVE' && !c.representative) invalid(field, 'No representative is verified for this resident. A representative acts only on a recognised basis a person has verified.');
}

// --- Reads -------------------------------------------------------------------------------

export function listCases(ctx: EngineContext, buildingId: string, asOf = londonDate()) {
  guard(ctx, 'R', 'Reading residents’ evacuation cases');
  const building = buildingOf(ctx, buildingId);
  const erased = storedOf(ctx, buildingId)
    .filter((c) => c.erasure)
    .map((c) => ({ caseId: c.caseId, closedOn: c.closedOn, erasedAt: c.erasure!.erasedAt, basis: c.erasure!.basis, plaintextHistory: c.erasure!.plaintextHistory }))
    .sort((a, b) => b.erasedAt.localeCompare(a.erasedAt));
  const cases = casesOf(ctx, buildingId)
    .map((c) => ({
      caseId: c.caseId,
      flatReference: c.flatReference,
      floor: c.floor,
      residentReference: c.residentReference,
      identifiedOn: c.identifiedOn,
      closedOn: c.closedOn,
      position: casePosition(c, asOf),
    }))
    .sort((a, b) => Number(a.closedOn !== null) - Number(b.closedOn !== null) || a.flatReference.localeCompare(b.flatReference, 'en-GB', { numeric: true }));
  return {
    asOf,
    notice: ADVISORY_NOTICE,
    privacy:
      'Restricted. That a resident is listed here says something about their health. Hold no diagnosis or condition here: the assessment stays where it was written, and this record holds its reference.',
    building: { buildingId, name: building.name },
    cases,
    erased,
    open: cases.filter((c) => c.closedOn === null).length,
    vocabulary: EVACUATION_VOCABULARY,
  };
}

export function caseDetail(ctx: EngineContext, buildingId: string, caseId: string, asOf = londonDate(), nameOf: (actorId: string) => string = (id) => id) {
  guard(ctx, 'R', 'Reading a resident’s evacuation case');
  const building = buildingOf(ctx, buildingId);
  const c = caseOf(ctx, buildingId, caseId);
  const people = new Set<string>([c.recordedBy]);
  for (const id of [c.representative?.verifiedBy, ...c.measures.map((m) => m.decidedBy), ...c.statements.map((s) => s.by), ...c.reviews.map((r) => r.by), ...c.consents.map((x) => x.recordedBy), ...c.disclosures.flatMap((d) => [d.preparedBy, d.recordedBy])]) if (id) people.add(id);
  return {
    asOf,
    notice: ADVISORY_NOTICE,
    privacy: 'Restricted. Record what was done and when, never a diagnosis or a condition.',
    building: { buildingId, name: building.name },
    case: c,
    position: casePosition(c, asOf),
    names: Object.fromEntries([...people].map((id) => [id, nameOf(id)])),
    vocabulary: EVACUATION_VOCABULARY,
  };
}

// --- Commands ----------------------------------------------------------------------------

export function openCase(ctx: EngineContext, buildingId: string, input: { householdId?: unknown; residentReference?: unknown; identifiedOn?: unknown; identifiedHow?: unknown }): EvacuationCase {
  guard(ctx, 'C', 'A resident’s evacuation case');
  buildingOf(ctx, buildingId);
  const household = companyRecords<FireHousehold>(ctx, 'FireHousehold').find((h) => h.buildingId === buildingId && h.householdId === input.householdId);
  if (!household) invalid('householdId', 'No such household in this building');
  if (household.movedOutOn) invalid('householdId', 'This household has moved out');
  const residentReference = text(input.residentReference, 'residentReference', 2, 40);
  if (casesOf(ctx, buildingId).some((c) => c.closedOn === null && c.householdId === household.householdId && c.residentReference.toLowerCase() === residentReference.toLowerCase())) {
    throw new ConflictError('This resident already has an open case', 'FIRE_CASE_OPEN');
  }
  const identifiedOn = pastDate(input.identifiedOn, 'identifiedOn');
  const record: EvacuationCase = {
    caseId: ulid(),
    buildingId,
    householdId: household.householdId,
    flatReference: household.flatReference,
    floor: household.floor,
    residentReference,
    identifiedOn,
    identifiedHow: oneOf(input.identifiedHow, 'identifiedHow', IDENTIFIED_HOW),
    representative: null,
    offer: null,
    assessment: null,
    measures: [],
    statements: [],
    reviews: [],
    consents: [],
    disclosures: [],
    closedOn: null,
    closeReason: null,
    recordedBy: ctx.auth.actorId,
    recordedAt: now(),
  };
  return save(ctx, { eventType: 'FIRE_EVACUATION_CASE_OPENED' }, record);
}

export function verifyRepresentative(ctx: EngineContext, buildingId: string, caseId: string, input: { basis?: unknown; scope?: unknown; evidenceReference?: unknown }): EvacuationCase {
  guard(ctx, 'A', 'Verifying a representative');
  const c = caseOf(ctx, buildingId, caseId);
  open(c);
  return save(ctx, { eventType: 'FIRE_EVACUATION_REPRESENTATIVE_VERIFIED' }, {
    ...c,
    representative: {
      basis: oneOf(input.basis, 'basis', REPRESENTATIVE_BASES),
      scope: text(input.scope, 'scope', 10, 500),
      evidenceReference: text(input.evidenceReference, 'evidenceReference', 3, 200),
      verifiedBy: ctx.auth.actorId,
      verifiedOn: londonDate(),
    },
  });
}

export function recordOffer(ctx: EngineContext, buildingId: string, caseId: string, input: { offeredOn?: unknown; channel?: unknown }): EvacuationCase {
  guard(ctx, 'U', 'Recording an offer of assessment');
  const c = caseOf(ctx, buildingId, caseId);
  open(c);
  if (c.offer) throw new ConflictError('The offer is already recorded', 'FIRE_CASE_OFFERED');
  const offeredOn = pastDate(input.offeredOn, 'offeredOn');
  if (offeredOn < c.identifiedOn) invalid('offeredOn', 'Before the resident was identified');
  return save(ctx, { eventType: 'FIRE_EVACUATION_OFFER_RECORDED' }, { ...c, offer: { offeredOn, channel: oneOf(input.channel, 'channel', OFFER_CHANNELS), response: null, respondedOn: null, respondedBy: null } });
}

export function recordResponse(ctx: EngineContext, buildingId: string, caseId: string, input: { response?: unknown; respondedOn?: unknown; respondedBy?: unknown }): EvacuationCase {
  guard(ctx, 'U', 'Recording the answer to an offer');
  const c = caseOf(ctx, buildingId, caseId);
  open(c);
  if (!c.offer) throw new ConflictError('No offer is recorded', 'FIRE_CASE_NOT_OFFERED');
  if (c.offer.response) throw new ConflictError('The answer is already recorded', 'FIRE_CASE_ANSWERED');
  const respondedOn = pastDate(input.respondedOn, 'respondedOn');
  if (respondedOn < c.offer.offeredOn) invalid('respondedOn', 'Before the offer was made');
  const respondedBy = oneOf(input.respondedBy, 'respondedBy', PARTIES);
  byRepresentative(c, respondedBy, 'respondedBy');
  return save(ctx, { eventType: 'FIRE_EVACUATION_RESPONSE_RECORDED' }, { ...c, offer: { ...c.offer, response: oneOf(input.response, 'response', RESPONSES), respondedOn, respondedBy } });
}

export function recordAssessment(ctx: EngineContext, buildingId: string, caseId: string, input: { assessedOn?: unknown; assessorName?: unknown; assessorCompetence?: unknown; reportReference?: unknown }): EvacuationCase {
  guard(ctx, 'U', 'Recording an assessment');
  const c = caseOf(ctx, buildingId, caseId);
  open(c);
  if (c.offer?.response !== 'ACCEPTED') throw new ConflictError('An assessment follows an offer the resident accepted', 'FIRE_CASE_NOT_ACCEPTED');
  if (c.assessment) throw new ConflictError('The assessment is already recorded; a later one is recorded as a review', 'FIRE_CASE_ASSESSED');
  const assessedOn = pastDate(input.assessedOn, 'assessedOn');
  if (assessedOn < c.offer.respondedOn!) invalid('assessedOn', 'Before the resident accepted');
  return save(ctx, { eventType: 'FIRE_EVACUATION_ASSESSMENT_RECORDED' }, {
    ...c,
    assessment: {
      assessedOn,
      assessorName: text(input.assessorName, 'assessorName', 2, 200),
      assessorCompetence: text(input.assessorCompetence, 'assessorCompetence', 10, 500),
      reportReference: text(input.reportReference, 'reportReference', 3, 200),
    },
  });
}

export function addMeasure(ctx: EngineContext, buildingId: string, caseId: string, input: { description?: unknown }): EvacuationCase {
  guard(ctx, 'C', 'Adding a measure');
  const c = caseOf(ctx, buildingId, caseId);
  open(c);
  if (!c.assessment) throw new ConflictError('Measures follow the assessment and the discussion of it', 'FIRE_CASE_NOT_ASSESSED');
  const measure = { measureId: ulid(), description: text(input.description, 'description', 10, 1000), decision: null, reason: null, decidedBy: null, decidedOn: null, implementedOn: null };
  return save(ctx, { eventType: 'FIRE_EVACUATION_MEASURE_ADDED' }, { ...c, measures: [...c.measures, measure] });
}

export function decideMeasure(ctx: EngineContext, buildingId: string, caseId: string, measureId: string, input: { decision?: unknown; reason?: unknown }): EvacuationCase {
  guard(ctx, 'A', 'Deciding a measure');
  const c = caseOf(ctx, buildingId, caseId);
  open(c);
  const measure = c.measures.find((m) => m.measureId === measureId);
  if (!measure) throw new NotFoundError('No such measure on this case');
  if (measure.decision) throw new ConflictError('This measure is already decided', 'FIRE_MEASURE_DECIDED');
  const decision = oneOf(input.decision, 'decision', MEASURE_DECISIONS);
  // Not reasonable is a judgement a person makes and explains; nothing here makes it for them.
  const reason = text(input.reason, 'reason', decision === 'NOT_REASONABLE' ? 30 : 10, 2000);
  return save(ctx, { eventType: 'FIRE_EVACUATION_MEASURE_DECIDED' }, {
    ...c,
    measures: c.measures.map((m) => (m.measureId === measureId ? { ...m, decision, reason, decidedBy: ctx.auth.actorId, decidedOn: londonDate() } : m)),
  });
}

export function implementMeasure(ctx: EngineContext, buildingId: string, caseId: string, measureId: string, input: { implementedOn?: unknown }): EvacuationCase {
  guard(ctx, 'U', 'Recording a measure in place');
  const c = caseOf(ctx, buildingId, caseId);
  open(c);
  const measure = c.measures.find((m) => m.measureId === measureId);
  if (!measure) throw new NotFoundError('No such measure on this case');
  if (measure.decision !== 'IMPLEMENT') throw new ConflictError('Only a measure decided to be implemented is put in place', 'FIRE_MEASURE_NOT_DECIDED');
  if (measure.implementedOn) throw new ConflictError('This measure is already recorded as in place', 'FIRE_MEASURE_IMPLEMENTED');
  const implementedOn = pastDate(input.implementedOn, 'implementedOn');
  if (implementedOn < measure.decidedOn!) invalid('implementedOn', 'Before it was decided');
  return save(ctx, { eventType: 'FIRE_EVACUATION_MEASURE_IMPLEMENTED' }, { ...c, measures: c.measures.map((m) => (m.measureId === measureId ? { ...m, implementedOn } : m)) });
}

export function recordStatement(
  ctx: EngineContext,
  buildingId: string,
  caseId: string,
  input: { outcome?: unknown; on?: unknown; copyGivenOn?: unknown; documentReference?: unknown; note?: unknown },
): EvacuationCase {
  guard(ctx, 'A', 'Recording an evacuation statement');
  const c = caseOf(ctx, buildingId, caseId);
  open(c);
  if (!c.assessment && c.offer?.response !== 'DECLINED') throw new ConflictError('A statement follows the assessment, or an offer the resident declined', 'FIRE_CASE_NOT_READY');
  const outcome = oneOf(input.outcome, 'outcome', ['AGREED', 'NOT_AGREED'] as const);
  const on = pastDate(input.on, 'on');
  const since = c.assessment?.assessedOn ?? c.offer?.respondedOn ?? c.identifiedOn;
  if (on < since) invalid('on', 'Before the assessment or the answer to the offer');
  let statement: EvacuationCase['statements'][number];
  if (outcome === 'AGREED') {
    const copyGivenOn = pastDate(input.copyGivenOn, 'copyGivenOn');
    if (copyGivenOn < on) invalid('copyGivenOn', 'The copy is given once the statement is agreed');
    statement = { outcome, on, copyGivenOn, documentReference: text(input.documentReference, 'documentReference', 3, 200), note: optionalText(input.note, 'note', 1000) ?? null, by: ctx.auth.actorId };
  } else {
    statement = { outcome, on, copyGivenOn: null, documentReference: null, note: text(input.note, 'note', 20, 1000), by: ctx.auth.actorId };
  }
  return save(ctx, { eventType: 'FIRE_EVACUATION_STATEMENT_RECORDED' }, { ...c, statements: [...c.statements, statement] });
}

export function recordReview(ctx: EngineContext, buildingId: string, caseId: string, input: { reviewedOn?: unknown; trigger?: unknown; outcome?: unknown }): EvacuationCase {
  guard(ctx, 'A', 'Recording a review');
  const c = caseOf(ctx, buildingId, caseId);
  open(c);
  if (!c.assessment && !c.statements.length) throw new ConflictError('A review follows an assessment or a statement', 'FIRE_CASE_NOTHING_TO_REVIEW');
  const reviewedOn = pastDate(input.reviewedOn, 'reviewedOn');
  const since = [c.assessment?.assessedOn, ...c.statements.map((s) => s.on), ...c.reviews.map((r) => r.reviewedOn)].filter((d): d is string => Boolean(d)).sort().at(-1)!;
  if (reviewedOn < since) invalid('reviewedOn', `Before the last assessment, statement or review, on ${since}`);
  return save(ctx, { eventType: 'FIRE_EVACUATION_REVIEW_RECORDED' }, {
    ...c,
    reviews: [...c.reviews, { reviewedOn, trigger: oneOf(input.trigger, 'trigger', REVIEW_TRIGGERS), outcome: text(input.outcome, 'outcome', 10, 2000), by: ctx.auth.actorId }],
  });
}

export function recordConsent(
  ctx: EngineContext,
  buildingId: string,
  caseId: string,
  input: { givenOn?: unknown; givenBy?: unknown; fields?: unknown; assistance?: unknown; recipient?: unknown },
): EvacuationCase {
  guard(ctx, 'U', 'Recording consent');
  const c = caseOf(ctx, buildingId, caseId);
  open(c);
  if (c.consents.some((x) => !x.withdrawnOn)) throw new ConflictError('A consent is already in force. Record its withdrawal before a new one.', 'FIRE_CONSENT_IN_FORCE');
  const givenBy = oneOf(input.givenBy, 'givenBy', PARTIES);
  byRepresentative(c, givenBy, 'givenBy');
  if (!Array.isArray(input.fields) || input.fields.length === 0) invalid('fields', 'Choose what the resident agreed to have disclosed');
  const fields = [...new Set(input.fields.map((f) => oneOf(f, 'fields', DISCLOSABLE)))];
  const assistance = fields.includes('ASSISTANCE') ? text(input.assistance, 'assistance', 5, 200) : null;
  if (!fields.includes('ASSISTANCE') && input.assistance) invalid('assistance', 'The degree of assistance is only recorded when the resident agreed to disclose it');
  return save(ctx, { eventType: 'FIRE_EVACUATION_CONSENT_RECORDED' }, {
    ...c,
    consents: [
      ...c.consents,
      { consentId: ulid(), givenOn: pastDate(input.givenOn, 'givenOn'), givenBy, fields, assistance, recipient: text(input.recipient, 'recipient', 3, 300), recordedBy: ctx.auth.actorId, withdrawnOn: null, withdrawalNote: null },
    ],
  });
}

export function withdrawConsent(ctx: EngineContext, buildingId: string, caseId: string, input: { withdrawnOn?: unknown; note?: unknown }): EvacuationCase {
  guard(ctx, 'U', 'Recording a withdrawal of consent');
  const c = caseOf(ctx, buildingId, caseId);
  // A withdrawal is honoured on a closed case too.
  const consent = c.consents.find((x) => !x.withdrawnOn);
  if (!consent) throw new ConflictError('No consent is in force', 'FIRE_CONSENT_NONE');
  const withdrawnOn = pastDate(input.withdrawnOn, 'withdrawnOn');
  if (withdrawnOn < consent.givenOn) invalid('withdrawnOn', 'Before the consent was given');
  return save(ctx, { eventType: 'FIRE_EVACUATION_CONSENT_WITHDRAWN' }, {
    ...c,
    consents: c.consents.map((x) => (x.consentId === consent.consentId ? { ...x, withdrawnOn, withdrawalNote: text(input.note, 'note', 5, 1000) } : x)),
    disclosures: c.disclosures.map((d) => (d.consentId === consent.consentId && d.state === 'PREPARED' ? { ...d, state: 'CANCELLED' as const, cancelledReason: 'Consent withdrawn before it was sent' } : d)),
  });
}

export function prepareDisclosure(ctx: EngineContext, buildingId: string, caseId: string): EvacuationCase {
  guard(ctx, 'C', 'Preparing a disclosure');
  const c = caseOf(ctx, buildingId, caseId);
  open(c);
  const consent = c.consents.find((x) => !x.withdrawnOn);
  if (!consent) throw new ForbiddenError('Nothing is disclosed without the resident’s consent in force', 'FIRE_CONSENT_NONE');
  if (c.disclosures.some((d) => d.state === 'PREPARED')) throw new ConflictError('A disclosure is already prepared and not yet sent', 'FIRE_DISCLOSURE_PENDING');
  // Only the consented fields, read from the record as it stands.
  const content: EvacuationCase['disclosures'][number]['content'] = {};
  if (consent.fields.includes('FLAT')) content.flat = c.flatReference;
  if (consent.fields.includes('FLOOR')) content.floor = c.floor;
  if (consent.fields.includes('ASSISTANCE')) content.assistance = consent.assistance!;
  if (consent.fields.includes('STATEMENT_EXISTS')) content.statementExists = c.statements.at(-1)?.outcome === 'AGREED';
  return save(ctx, { eventType: 'FIRE_EVACUATION_DISCLOSURE_PREPARED' }, {
    ...c,
    disclosures: [...c.disclosures, { disclosureId: ulid(), consentId: consent.consentId, content, preparedBy: ctx.auth.actorId, preparedOn: londonDate(), state: 'PREPARED', sentOn: null, channel: null, recordedBy: null, cancelledReason: null }],
  });
}

export function recordDisclosureSent(ctx: EngineContext, buildingId: string, caseId: string, disclosureId: string, input: { sentOn?: unknown; channel?: unknown }): EvacuationCase {
  guard(ctx, 'U', 'Recording a disclosure sent');
  const c = caseOf(ctx, buildingId, caseId);
  const disclosure = c.disclosures.find((d) => d.disclosureId === disclosureId);
  if (!disclosure) throw new NotFoundError('No such disclosure on this case');
  if (disclosure.state === 'CANCELLED') throw new ConflictError('This disclosure was cancelled: the consent it rested on was withdrawn', 'FIRE_DISCLOSURE_CANCELLED');
  if (disclosure.state === 'SENT') throw new ConflictError('This disclosure is already recorded as sent', 'FIRE_DISCLOSURE_SENT');
  const sentOn = pastDate(input.sentOn, 'sentOn');
  if (sentOn < disclosure.preparedOn) invalid('sentOn', 'Before it was prepared');
  return save(ctx, { eventType: 'FIRE_EVACUATION_DISCLOSURE_SENT' }, {
    ...c,
    disclosures: c.disclosures.map((d) => (d.disclosureId === disclosureId ? { ...d, state: 'SENT' as const, sentOn, channel: oneOf(input.channel, 'channel', DISCLOSURE_CHANNELS), recordedBy: ctx.auth.actorId } : d)),
  });
}

export function closeCase(ctx: EngineContext, buildingId: string, caseId: string, input: { closedOn?: unknown; reason?: unknown; note?: unknown }): EvacuationCase {
  guard(ctx, 'A', 'Closing a case');
  const c = caseOf(ctx, buildingId, caseId);
  open(c);
  const closedOn = pastDate(input.closedOn, 'closedOn');
  if (closedOn < c.identifiedOn) invalid('closedOn', 'Before the case was opened');
  const reason = oneOf(input.reason, 'reason', CLOSE_REASONS);
  return save(ctx, { eventType: 'FIRE_EVACUATION_CASE_CLOSED' }, {
    ...c,
    closedOn,
    closeReason: `${reason}: ${text(input.note, 'note', 5, 1000)}`,
    // Nothing prepared goes out once a case is closed.
    disclosures: c.disclosures.map((d) => (d.state === 'PREPARED' ? { ...d, state: 'CANCELLED' as const, cancelledReason: 'Case closed before it was sent' } : d)),
  });
}

/**
 * Erase a resident's case. The key is destroyed, so every event of the case
 * is unreadable from then on, by anybody, and the chain still verifies. Only a
 * closed case: an open one is a resident's live evacuation arrangements. What
 * stays is that a case existed in this building, when it closed, and who
 * erased it, when and on what basis.
 */
export function eraseCase(ctx: EngineContext, buildingId: string, caseId: string, input: { basis?: unknown; reference?: unknown; attestation?: unknown }): CaseErasure {
  guard(ctx, 'A', 'Erasing a resident’s evacuation case');
  buildingOf(ctx, buildingId);
  const stored = storedOf(ctx, buildingId).find((c) => c.caseId === caseId);
  if (!stored) throw new NotFoundError('No such case in this building');
  if (stored.erasure) throw new ConflictError(`This case was erased on ${stored.erasure.erasedAt.slice(0, 10)}`, 'FIRE_CASE_ERASED');
  const c = unseal(ctx, stored);
  if (!c.closedOn) throw new ConflictError('Close the case first. An open case is the resident’s live evacuation arrangements, and erasing it would leave them without one.', 'FIRE_CASE_OPEN');
  const basis = oneOf(input.basis, 'basis', ERASURE_BASES);
  const reference = text(input.reference, 'reference', 2, 60);
  if (input.attestation !== true) invalid('attestation', 'Confirm that the case may be erased and that this cannot be undone');
  // A sealed case's patches name only caseId, buildingId, closedOn and sealed;
  // a case written in the clear names its fields (or removes them, when it was sealed).
  const plaintextHistory = ctx.ledger.eventsForEntity({ refType: 'FireEvacuationCase', refId: caseId }).some((event) => JSON.stringify(event.diff).includes('residentReference'));
  const erasure: CaseErasure = { erasedAt: now(), erasedBy: ctx.auth.actorId, basis, reference, plaintextHistory };
  const next: StoredCase = { caseId, buildingId, closedOn: c.closedOn, erasure };
  commit(ctx, { eventType: 'FIRE_EVACUATION_CASE_ERASED', refType: 'FireEvacuationCase', refId: caseId, state: next });
  destroyKey(keyOfCase(ctx.tenantId, caseId));
  return erasure;
}

/**
 * At boot, destroy any key whose case the record says is erased. The erasure
 * is committed before its key is destroyed, so a process that stopped between
 * the two leaves a key behind; this finishes the job.
 */
export function finishErasures(ledger: GoldenThreadLedger): number {
  let finished = 0;
  for (const record of ledger.entitiesOfType('FireEvacuationCase')) {
    const state = record.state as StoredCase;
    if (state.erasure && destroyKey(keyOfCase(record.tenantId, state.caseId))) finished += 1;
  }
  return finished;
}
