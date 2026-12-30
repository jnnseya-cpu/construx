import type { EngineContext } from '../engines/context.ts';
import { scheduleOf, type FireAsset, type FireInspection } from '../domain/firesafety/assets.ts';
import type { FireBuilding, FireBuildingProfile, FireDutyholder } from '../domain/firesafety/buildings.ts';
import { londonWallClock, positionOf, type FireFault } from '../domain/firesafety/faults.ts';
import { MOVE_IN_REMINDER_DAYS, residentsOf } from '../domain/firesafety/information.ts';
import { classify, FACT_LABELS, PREDICATE_SHORT_LABELS } from '../domain/firesafety/predicates.ts';
import { daysBetween } from '../domain/firesafety/schedule.ts';
import type { AgentDefinition, AgentOutput, Finding } from './types.ts';

/**
 * The fire safety register watch.
 *
 * Observes and never acts. It reads the company's fire safety register — held
 * on the tenancy's governance record — and says where the record is not being
 * kept: a building people live in with no verified profile, a draft nobody has
 * verified, a building with no Responsible Person in force, a verified
 * position that still rests on facts nobody has verified, checks owed, and a
 * fault whose report is required and not yet recorded as sent.
 *
 * Fault findings are read against the present moment, not the day asked: the
 * 24-hour condition runs on the clock, and a report owed now is owed now.
 *
 * It says nothing about what the law requires of a building. Every rule is an
 * unreviewed draft, so the watch reports only on the record: what is missing,
 * what is unverified and what is waiting for a second person.
 */

const DRAFT_WAITING_DAYS = 14;
/** Half the 24-hour window: a fault still open after this is flagged before the condition is met. */
const FAULT_APPROACHING_SECONDS = 12 * 3600;
const LIVED_IN = new Set(['OCCUPIED', 'PARTLY_OCCUPIED']);

export function fireSafetyFindings(ctx: EngineContext, on: string): Finding[] {
  const register = `${ctx.tenantId}-governance`;
  const list = (type: string) => ctx.ledger.list(register, type).filter((record) => record.tenantId === ctx.tenantId);
  const profiles = list('FireBuildingProfile').map((record) => ({ refId: record.refId, profile: record.state as unknown as FireBuildingProfile }));
  const dutyholders = list('FireDutyholder').map((record) => record.state as unknown as FireDutyholder);
  const assets = list('FireAsset').map((record) => record.state as unknown as FireAsset);
  const checks = list('FireInspection').map((record) => record.state as unknown as FireInspection);
  const faults = list('FireFault').map((record) => record.state as unknown as FireFault);
  const at = Date.now();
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

    const referenceOf = (assetId: string) => assets.find((asset) => asset.assetId === assetId)?.reference ?? 'an asset';
    for (const fault of faults.filter((candidate) => candidate.buildingId === building.buildingId && candidate.closedAt === null)) {
      const position = positionOf(fault, at);
      const where = `${building.name}: the fault in ${referenceOf(fault.assetId)}, identified ${londonWallClock(fault.identifiedAt).replace('T', ' ')}`;
      const evidence = [{ refType: 'FireFault', refId: fault.faultId, note: fault.description }];
      if (position.faultReport === 'REQUIRED' || position.faultReport === 'DRAFTED' || position.faultReport === 'APPROVED') {
        findings.push({
          key: `fire:fault-report-required:${fault.faultId}`,
          severity: 'URGENT',
          summary: `${where}, needs a report to the fire and rescue authority, and none is recorded as sent (${position.faultReport === 'REQUIRED' ? 'not drafted' : position.faultReport.toLowerCase()}).`,
          consequence: `Required since ${londonWallClock(position.requiredSince ?? position.conditionAt).replace('T', ' ')}. CONSTRUX sends nothing: the Responsible Person, or whoever acts for them, sends it and records it.`,
          evidence,
        });
      } else if (position.faultReport === 'MONITORING' && position.secondsSinceIdentified >= FAULT_APPROACHING_SECONDS) {
        findings.push({
          key: `fire:fault-approaching:${fault.faultId}`,
          severity: 'ATTENTION',
          summary: `${where}, is not put right and the 24-hour condition is met at ${londonWallClock(position.conditionAt).replace('T', ' ')}.`,
          consequence: 'If it will not be put right in time, record that now: the report is required from the moment that is known, not at 24 hours.',
          evidence,
        });
      }
      if (position.faultReport === 'DECISION_NEEDED') {
        findings.push({
          key: `fire:fault-decision:${fault.faultId}`,
          severity: 'ATTENTION',
          summary: `${where}, is put right and verified, and whether it is reported is left to a person.`,
          consequence: 'Restored at exactly 24 hours, or within them with no inability recorded: a competent person records the decision and the reasons.',
          evidence,
        });
      }
      if (position.restorationReport === 'REQUIRED' || position.restorationReport === 'DRAFTED' || position.restorationReport === 'APPROVED') {
        findings.push({
          key: `fire:restoration-report-owed:${fault.faultId}`,
          severity: 'ATTENTION',
          summary: `${where}, is put right; the report that it is restored is not yet recorded as sent.`,
          consequence: 'A reported fault is followed by a report that it has been put right. The fault cannot close until both are recorded as sent.',
          evidence,
        });
      }
      if (fault.scope === 'REVIEW_REQUIRED') {
        findings.push({
          key: `fire:fault-scope:${fault.faultId}`,
          severity: 'INFO',
          summary: `${where}, is on equipment whose place in the reporting regime is not settled.`,
          consequence: `${fault.scopeReason} Its report track is run all the same, so nothing is missed.`,
          evidence,
        });
      }
    }
    for (const asset of assets.filter((candidate) => candidate.buildingId === building.buildingId && candidate.status === 'IN_SERVICE')) {
      const latest = checks.filter((check) => check.assetId === asset.assetId).sort((a, b) => b.performedOn.localeCompare(a.performedOn) || b.recordedAt.localeCompare(a.recordedAt))[0];
      if (!latest || (latest.result !== 'FAIL' && latest.result !== 'PARTIAL')) continue;
      const followed = faults.some((fault) => fault.assetId === asset.assetId && (fault.inspectionId === latest.inspectionId || londonWallClock(fault.identifiedAt).slice(0, 10) >= latest.performedOn));
      if (followed) continue;
      findings.push({
        key: `fire:check-found-no-fault:${latest.inspectionId}`,
        severity: 'ATTENTION',
        summary: `${building.name}: the ${latest.result === 'FAIL' ? 'failed' : 'partial'} check of ${asset.reference} on ${latest.performedOn} found ${latest.defect ? `"${latest.defect}"` : 'something'}, and no fault is recorded for it.`,
        consequence: 'If it is a fault in a lift or fire-fighting equipment, the 24 hours run from that check. Record the fault from the asset, at the time it was found.',
        evidence: [{ refType: 'FireInspection', refId: latest.inspectionId, note: `${asset.reference}, ${latest.performedOn}` }],
      });
    }

    // What residents are owed: counts only. No flat is named in a finding, so the
    // watch says nothing about any household to whoever can read the register.
    const residents = residentsOf(ctx, building.buildingId, on);
    const info = residents.information;
    if (info.applicability === 'ACTIVE') {
      const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
      if (!info.current) {
        findings.push({
          key: `fire:no-resident-instructions:${building.buildingId}`,
          severity: 'ATTENTION',
          summary: `${building.name}: residents are owed fire safety instructions and no version is approved.`,
          consequence: 'One person drafts the instructions and another approves them; until then there is nothing to display or provide.',
          evidence: [{ refType: 'FireBuilding', refId: building.buildingId, note: info.reason }],
        });
      } else if (!info.current.display) {
        findings.push({
          key: `fire:instructions-not-displayed:${info.current.infoId}`,
          severity: 'ATTENTION',
          summary: `${building.name}: version ${info.current.version} of the residents’ instructions is approved and not recorded as displayed.`,
          consequence: 'The instructions are displayed conspicuously in the building as well as given to each household.',
          evidence: [{ refType: 'FireResidentInformation', refId: info.current.infoId, note: `Version ${info.current.version}` }],
        });
      }
      const moveInLate = info.households.filter((h) => h.moveIn !== 'DELIVERED' && h.moveIn !== 'NOT_OWED' && (h.moveInDays ?? 0) >= MOVE_IN_REMINDER_DAYS).length;
      if (moveInLate) {
        findings.push({
          key: `fire:move-in-instructions-owed:${building.buildingId}`,
          severity: 'ATTENTION',
          summary: `${building.name}: ${plural(moveInLate, 'household has', 'households have')} not had the instructions ${MOVE_IN_REMINDER_DAYS} days or more after moving in.`,
          consequence: 'New residents are given them as soon as reasonably practicable. The fourteen days is an internal reminder, not a legal date.',
          evidence: [{ refType: 'FireBuilding', refId: building.buildingId, note: `As of ${on}` }],
        });
      }
      if (info.counts.changeOwed) {
        findings.push({
          key: `fire:changed-instructions-owed:${building.buildingId}`,
          severity: 'ATTENTION',
          summary: `${building.name}: ${plural(info.counts.changeOwed, 'household has', 'households have')} not had version ${info.current?.version}, a material change.`,
          consequence: 'A material change goes to every household living there when it was approved. It does not reset the annual provision.',
          evidence: [{ refType: 'FireBuilding', refId: building.buildingId, note: `As of ${on}` }],
        });
      }
      if (info.counts.missed) {
        findings.push({
          key: `fire:annual-instructions-missed:${building.buildingId}`,
          severity: 'ATTENTION',
          summary: `${building.name}: ${plural(info.counts.missed, 'annual provision', 'annual provisions')} ended with a household not provided for.`,
          consequence: 'A missed period stays missed; the next provision does not erase it.',
          evidence: [{ refType: 'FireBuilding', refId: building.buildingId, note: `As of ${on}` }],
        });
      }
      if (info.period && info.counts.annualOwed && daysBetween(on, info.period.end) <= 60) {
        findings.push({
          key: `fire:annual-instructions-owed:${building.buildingId}:${info.period.key}`,
          severity: 'INFO',
          summary: `${building.name}: ${plural(info.counts.annualOwed, 'household has', 'households have')} not had the ${info.period.key} instructions, and the period ends on ${info.period.end}.`,
          consequence: 'Each household is provided for in each annual period, as well as on moving in.',
          evidence: [{ refType: 'FireBuilding', refId: building.buildingId, note: `Period ${info.period.start} to ${info.period.end}` }],
        });
      }
    }
    const plan = residents.plan;
    if (plan.applicability === 'ACTIVE') {
      const evidence = plan.current ? [{ refType: 'FireEvacuationPlan', refId: plan.current.planId, note: `Version ${plan.current.version}` }] : [{ refType: 'FireBuilding', refId: building.buildingId, note: plan.reason }];
      if (!plan.current) {
        findings.push({ key: `fire:no-evacuation-plan:${building.buildingId}`, severity: 'ATTENTION', summary: `${building.name}: an emergency evacuation plan is owed and none is approved.`, consequence: 'One person drafts the plan and another approves it; then it is supplied to the fire and rescue authority.', evidence });
      } else {
        if (!plan.current.supplied) {
          findings.push({ key: `fire:evacuation-plan-not-supplied:${plan.current.planId}`, severity: 'ATTENTION', summary: `${building.name}: version ${plan.current.version} of the evacuation plan is not recorded as supplied to the fire and rescue authority.`, consequence: 'CONSTRUX sends nothing. A person supplies it and records when, how and to whom.', evidence });
        } else if (plan.boxExists && !plan.current.boxCopyPlacedOn) {
          findings.push({ key: `fire:evacuation-plan-box-copy:${plan.current.planId}`, severity: 'INFO', summary: `${building.name}: no hard copy of version ${plan.current.version} of the evacuation plan is recorded in the secure information box.`, consequence: 'Where the building has a secure information box, a hard copy of the plan goes in it.', evidence });
        }
        if (plan.reviewState === 'OVERDUE' || plan.reviewState === 'DUE_SOON') {
          findings.push({ key: `fire:evacuation-plan-review:${plan.current.planId}`, severity: plan.reviewState === 'OVERDUE' ? 'ATTENTION' : 'INFO', summary: `${building.name}: the evacuation plan’s review ${plan.reviewState === 'OVERDUE' ? 'was due' : 'is due'} on ${plan.reviewDueOn}.`, consequence: 'It is reviewed within twelve months and every twelve months after; a review resets the clock.', evidence });
        }
      }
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
    'checks overdue or never made, faults whose report to the fire and rescue authority is required and not recorded as sent, ' +
    'what residents are owed of the fire safety instructions, and the evacuation plan.',
  activeIn: 'ANY',
  triggers: [
    { kind: 'SCHEDULE', at: '06:40' },
    { kind: 'EVENT', eventType: 'FIRE_BUILDING_REGISTERED' },
    { kind: 'EVENT', eventType: 'FIRE_PROFILE_DRAFTED' },
    { kind: 'EVENT', eventType: 'FIRE_DUTYHOLDER_ENDED' },
    { kind: 'EVENT', eventType: 'FIRE_INSPECTION_RECORDED' },
    { kind: 'EVENT', eventType: 'FIRE_FAULT_IDENTIFIED' },
    { kind: 'EVENT', eventType: 'FIRE_FAULT_INABILITY_DETERMINED' },
    { kind: 'EVENT', eventType: 'FIRE_FAULT_RESTORATION_VERIFIED' },
    { kind: 'EVENT', eventType: 'FIRE_INFORMATION_APPROVED' },
    { kind: 'EVENT', eventType: 'FIRE_EVACUATION_PLAN_APPROVED' },
  ],
  inputs: ['Buildings in the fire safety register', 'Profile revisions and their verification', 'Dutyholder assignments', 'Fire safety assets and their checks', 'Faults and their reports', 'Resident instructions and their provision, counted by household', 'The building evacuation plan'],
  outputs: [
    'Buildings people live in with no verified current profile',
    'Profile drafts waiting more than two weeks for verification',
    'Buildings people live in with no Responsible Person in force',
    'Verified positions with predicates still unknown, and the facts that would settle them',
    'Checks overdue or never recorded, under regimes that apply on the verified profile',
    'Lifts with no recorded designation in a building where monthly checks apply',
    'Faults whose report is required and not recorded as sent, faults twelve hours from the condition, decisions owed, restoration reports owed',
    'Failed or partial checks with no fault recorded',
    'Resident instructions not approved or not displayed; households owed them on moving in, after a material change or for the year; missed periods — counts only, no flat named',
    'An evacuation plan not approved, not supplied, without its box copy, or due for review',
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
