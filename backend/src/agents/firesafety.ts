import type { EngineContext } from '../engines/context.ts';
import { scheduleOf } from '../domain/firesafety/assets.ts';
import type { FireBuilding, FireBuildingProfile, FireDutyholder } from '../domain/firesafety/buildings.ts';
import { classify, FACT_LABELS, PREDICATE_SHORT_LABELS } from '../domain/firesafety/predicates.ts';
import type { AgentDefinition, AgentOutput, Finding } from './types.ts';

/**
 * The fire safety register watch.
 *
 * Observes and never acts. It reads the company's fire safety register — held
 * on the tenancy's governance record — and says where the record is not being
 * kept: a building people live in with no verified profile, a draft nobody has
 * verified, a building with no Responsible Person in force, and a verified
 * position that still rests on facts nobody has verified.
 *
 * It says nothing about what the law requires of a building. Every rule is an
 * unreviewed draft, so the watch reports only on the record: what is missing,
 * what is unverified and what is waiting for a second person.
 */

const DRAFT_WAITING_DAYS = 14;
const LIVED_IN = new Set(['OCCUPIED', 'PARTLY_OCCUPIED']);

export function fireSafetyFindings(ctx: EngineContext, on: string): Finding[] {
  const register = `${ctx.tenantId}-governance`;
  const list = (type: string) => ctx.ledger.list(register, type).filter((record) => record.tenantId === ctx.tenantId);
  const profiles = list('FireBuildingProfile').map((record) => ({ refId: record.refId, profile: record.state as unknown as FireBuildingProfile }));
  const dutyholders = list('FireDutyholder').map((record) => record.state as unknown as FireDutyholder);
  const findings: Finding[] = [];

  for (const record of list('FireBuilding')) {
    const building = record.state as unknown as FireBuilding;
    const mine = profiles.filter((entry) => entry.profile.buildingId === building.buildingId);
    const current = mine.find((entry) => entry.profile.purpose === 'CURRENT' && entry.profile.state === 'VERIFIED');
    const livedIn = LIVED_IN.has(building.operationalStatus);

    if (livedIn && !current) {
      findings.push({
        key: `fire:no-verified-profile:${building.buildingId}`,
        severity: 'ATTENTION',
        summary: `${building.name} is recorded as ${building.operationalStatus === 'OCCUPIED' ? 'occupied' : 'partly occupied'} and has no verified current profile.`,
        consequence: 'Until its facts are verified, the register cannot say which of the fire safety regimes it falls under.',
        evidence: [{ refType: 'FireBuilding', refId: building.buildingId, note: `Registered ${building.registeredAt.slice(0, 10)}` }],
      });
    }

    for (const entry of mine.filter((candidate) => candidate.profile.state === 'DRAFT')) {
      const age = Math.floor((Date.parse(`${on}T00:00:00Z`) - Date.parse(entry.profile.draftedAt)) / 86_400_000);
      if (age <= DRAFT_WAITING_DAYS) continue;
      findings.push({
        key: `fire:draft-waiting:${entry.refId}`,
        severity: 'INFO',
        summary: `${building.name}: the ${entry.profile.purpose.toLowerCase()} profile, revision ${entry.profile.revision}, has waited ${age} days for a second person to verify it.`,
        consequence: 'A draft is never the building’s position; the facts in it count for nothing until somebody else checks them.',
        evidence: [{ refType: 'FireBuildingProfile', refId: entry.refId, note: `Drafted ${entry.profile.draftedAt.slice(0, 10)}` }],
      });
    }

    const responsible = dutyholders.filter(
      (duty) => duty.buildingId === building.buildingId && duty.role === 'RESPONSIBLE_PERSON' && duty.effectiveFrom <= on && (duty.endedOn === null || duty.endedOn > on),
    );
    if (livedIn && responsible.length === 0) {
      findings.push({
        key: `fire:no-responsible-person:${building.buildingId}`,
        severity: 'ATTENTION',
        summary: `${building.name} has no Responsible Person recorded in force.`,
        consequence: 'The register cannot say who holds the duties for the building, or for which part of it.',
        evidence: [{ refType: 'FireBuilding', refId: building.buildingId, note: 'No current Responsible Person assignment' }],
      });
    }

    const schedule = scheduleOf(ctx, building.buildingId, on);
    const owed = schedule.counts.OVERDUE + schedule.counts.NO_HISTORY;
    if (owed > 0) {
      findings.push({
        key: `fire:checks-owed:${building.buildingId}`,
        severity: 'ATTENTION',
        summary: `${building.name}: ${schedule.counts.OVERDUE} check${schedule.counts.OVERDUE === 1 ? ' is' : 's are'} overdue and ${schedule.counts.NO_HISTORY} asset${schedule.counts.NO_HISTORY === 1 ? ' has' : 's have'} no check on record, under regimes that apply on the verified profile.`,
        consequence: 'An asset with no check on record is due now; an overdue check stays overdue until one is made, and the late period stays on the record.',
        evidence: [{ refType: 'FireBuilding', refId: building.buildingId, note: `Schedule as of ${on}` }],
      });
    }
    const undesignated = schedule.regimes.flatMap((regime) => (regime.applicability === 'ACTIVE' ? regime.items : [])).filter((item) => item.state === 'DESIGNATION_UNKNOWN');
    if (undesignated.length > 0) {
      findings.push({
        key: `fire:lift-designation-unknown:${building.buildingId}`,
        severity: 'INFO',
        summary: `${building.name}: ${undesignated.map((item) => item.reference).join(', ')} ${undesignated.length === 1 ? 'has' : 'have'} no recorded designation, so whether a monthly check is owed is not known.`,
        consequence: 'A lift for firefighters or evacuation is owed a monthly routine check; an ordinary lift is not. A person records which it is.',
        evidence: undesignated.map((item) => ({ refType: 'FireAsset', refId: item.assetId, note: item.location })),
      });
    }

    if (current) {
      const unknown = Object.values(classify(current.profile.facts, on).predicates).filter((predicate) => predicate.value === 'UNKNOWN');
      if (unknown.length > 0) {
        const facts = [...new Set(unknown.flatMap((predicate) => predicate.factsToVerify))].map((fact) => FACT_LABELS[fact].toLowerCase());
        findings.push({
          key: `fire:unknown-predicates:${current.refId}`,
          severity: 'INFO',
          summary: `${building.name}: ${unknown.map((predicate) => PREDICATE_SHORT_LABELS[predicate.key]).join(', ')} ${unknown.length === 1 ? 'is' : 'are'} unknown on the verified profile until ${facts.join(', ')} ${facts.length === 1 ? 'is' : 'are'} verified.`,
          consequence: 'An unknown is shown as unknown, never as no; a new profile revision with these facts settles it.',
          evidence: [{ refType: 'FireBuildingProfile', refId: current.refId, note: `Verified ${String(current.profile.verifiedAt).slice(0, 10)}` }],
        });
      }
    }
  }
  return findings;
}

export const fireSafetyWatchAgent: AgentDefinition = {
  name: 'fire safety register watch',
  agentId: 'AGT-FIRE-WATCH',
  division: 'COMPLIANCE',
  purpose:
    'Watches the company’s fire safety register and says where it is not being kept: buildings people live in with no ' +
    'verified profile, drafts waiting for a second person, no Responsible Person in force, positions resting on unverified facts, ' +
    'and checks overdue or never made.',
  activeIn: 'ANY',
  triggers: [
    { kind: 'SCHEDULE', at: '06:40' },
    { kind: 'EVENT', eventType: 'FIRE_BUILDING_REGISTERED' },
    { kind: 'EVENT', eventType: 'FIRE_PROFILE_DRAFTED' },
    { kind: 'EVENT', eventType: 'FIRE_DUTYHOLDER_ENDED' },
    { kind: 'EVENT', eventType: 'FIRE_INSPECTION_RECORDED' },
  ],
  inputs: ['Buildings in the fire safety register', 'Profile revisions and their verification', 'Dutyholder assignments', 'Fire safety assets and their checks'],
  outputs: [
    'Buildings people live in with no verified current profile',
    'Profile drafts waiting more than two weeks for verification',
    'Buildings people live in with no Responsible Person in force',
    'Verified positions with predicates still unknown, and the facts that would settle them',
    'Checks overdue or never recorded, under regimes that apply on the verified profile',
    'Lifts with no recorded designation in a building where monthly checks apply',
  ],
  emits: [],
  hitl: 'REVIEW',
  confidenceFloor: 0.9,
  acuTier: 'LOW',
  memory: { reads: ['PROJECT'], writes: [] },
  mandate: {
    reads: ['FIRE_SAFETY'],
    proposes: [],
    approvers: ['OWNER'],
    maxUnattended: 'OBSERVE',
  },
  evaluate(ctx: EngineContext): AgentOutput {
    return { findings: fireSafetyFindings(ctx, new Date().toISOString().slice(0, 10)), proposals: [] };
  },
};

export const FIRE_SAFETY_AGENTS: AgentDefinition[] = [fireSafetyWatchAgent];
