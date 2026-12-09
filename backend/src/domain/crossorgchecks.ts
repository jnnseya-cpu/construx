import { config } from '../config.ts';
import type { Platform } from '../platform.ts';
import type { AcuSponsorship } from '../billing/sponsorship.ts';
import { sponsorshipInForce } from '../billing/sponsorship.ts';
import { devicesFor } from '../identity/devices.ts';
import { membershipInForce, membershipsOf, type ProjectMembership } from './membership.ts';

/**
 * Checks over the cross-organisation structure that no single command can make.
 *
 * Every command on a membership or a sponsorship is checked when it is made.
 * What none of them can see is the pattern several of them form over time:
 *
 * - **One sign-in, more than one person** — an external identity signed in
 *   from more machines within the window than one person uses, or one email
 *   address brought on as belonging to two different organisations. One person,
 *   one home organisation is the rule the licensing rests on; a shared login is
 *   how it is got round, and it also makes every record it signs
 *   unattributable.
 * - **Dormant external access** — an external membership in force whose
 *   identity has written nothing on the project for longer than the configured
 *   window. Access nobody uses is access nobody is watching.
 * - **Reciprocal sponsorship** — this organisation funds AI for another's
 *   people while that organisation funds AI for this one's. Each is a lawful
 *   host courtesy; together each firm's people run on the other's wallet,
 *   outside the limits their own organisation set.
 *
 * Read only, and nothing is decided here: a finding names the records, why it
 * was raised and what a person can do about it. Only what this organisation can
 * already see is used — its own memberships, the sponsorships it raised, and the
 * ones raised for its own people elsewhere — so a longer chain through firms it
 * has no dealings with is deliberately not traced: tracing it would tell this
 * organisation who a third firm sponsors.
 */

export type CrossOrgFinding = {
  code: 'SHARED_IDENTITY' | 'PERSON_TWO_ORGANISATIONS' | 'DORMANT_EXTERNAL_MEMBERSHIP' | 'RECIPROCAL_SPONSORSHIP';
  severity: 'HIGH' | 'WARN';
  projectIds: string[];
  membershipIds: string[];
  sponsorshipIds: string[];
  detail: string;
  remedy: string;
};

const DAY_MS = 86_400_000;
const lower = (email: string) => email.trim().toLowerCase();

function external(membership: ProjectMembership): boolean {
  return membership.scope === 'PROJECT' && membership.status !== 'REVOKED' && membership.status !== 'EXPIRED';
}

function sponsorships(platform: Platform): AcuSponsorship[] {
  return platform.ledger.entitiesOfType('AcuSponsorship').map((record) => record.state as unknown as AcuSponsorship);
}

/** The person a sponsorship funds, and the organisation they belong to. */
function fundedMember(platform: Platform, sponsorship: AcuSponsorship): ProjectMembership | undefined {
  const record = platform.ledger.get({ refType: 'ProjectMembership', refId: sponsorship.membershipId });
  return record ? (record.state as unknown as ProjectMembership) : undefined;
}

export function crossOrganisationChecks(platform: Platform, tenantId: string, now = new Date()) {
  const dormantAfterDays = config.ops.externalDormantAfterDays;
  const memberships = membershipsOf(platform, tenantId).filter(external);
  const findings: CrossOrgFinding[] = [];

  // One identity, used from more machines at once than one person uses. An
  // address cannot change once an identity holds it, so a shared login shows
  // here: the device register names every machine an identity's sessions are
  // bound to and when each was last used.
  const windowStart = now.getTime() - config.ops.externalSharedDeviceWindowDays * DAY_MS;
  const byUser = new Map<string, ProjectMembership[]>();
  for (const membership of memberships) {
    if (!membership.userId || !membershipInForce(membership, now)) continue;
    byUser.set(membership.userId, [...(byUser.get(membership.userId) ?? []), membership]);
  }
  for (const [userId, held] of byUser) {
    const recent = devicesFor(userId).filter((device) => device.status === 'ACTIVE' && device.lastSeenAt && Date.parse(device.lastSeenAt) >= windowStart);
    if (recent.length <= config.ops.externalSharedDeviceLimit) continue;
    findings.push({
      code: 'SHARED_IDENTITY',
      severity: 'HIGH',
      projectIds: [...new Set(held.map((membership) => membership.projectId))],
      membershipIds: held.map((membership) => membership.id),
      sponsorshipIds: [],
      detail: `${held[0]!.person.name} (${held[0]!.homeOrganisation.name}) has been signed in from ${recent.length} machines in the last ${config.ops.externalSharedDeviceWindowDays} days: ${recent.map((device) => device.label).join(', ')}. One sign-in used by several people makes everything it records unattributable.`,
      remedy: 'Ask the person which machines are theirs and revoke the others; if the sign-in is shared, suspend the membership and invite each person separately.',
    });
  }

  // One address, two organisations.
  const byEmail = new Map<string, ProjectMembership[]>();
  for (const membership of memberships) {
    const email = lower(membership.person.email);
    byEmail.set(email, [...(byEmail.get(email) ?? []), membership]);
  }
  for (const [email, held] of byEmail) {
    const homes = [...new Map(held.map((membership) => [membership.homeOrganisation.tenantId ?? `name:${membership.homeOrganisation.name.trim().toLowerCase()}`, membership.homeOrganisation.name])).values()];
    if (homes.length < 2) continue;
    findings.push({
      code: 'PERSON_TWO_ORGANISATIONS',
      severity: 'HIGH',
      projectIds: [...new Set(held.map((membership) => membership.projectId))],
      membershipIds: held.map((membership) => membership.id),
      sponsorshipIds: [],
      detail: `${email} has been brought on as belonging to ${homes.join(' and ')}. A person has one home organisation, and the licence and the sponsorship follow it.`,
      remedy: 'Confirm which organisation the person works for and revoke the membership that names the other.',
    });
  }

  // Access in force that nobody has used.
  const lastActivity = new Map<string, string>();
  for (const projectId of new Set(memberships.map((membership) => membership.projectId))) {
    for (const event of platform.ledger.events({ projectId, tenantId })) {
      const key = `${projectId}:${event.actor.refId}`;
      if ((lastActivity.get(key) ?? '') < event.timestamp) lastActivity.set(key, event.timestamp);
    }
  }
  for (const membership of memberships) {
    if (!membershipInForce(membership, now) || !membership.userId) continue;
    const last = lastActivity.get(`${membership.projectId}:${membership.userId}`);
    const since = last ?? membership.startsAt;
    const idleDays = Math.floor((now.getTime() - Date.parse(since)) / DAY_MS);
    if (idleDays < dormantAfterDays) continue;
    findings.push({
      code: 'DORMANT_EXTERNAL_MEMBERSHIP',
      severity: 'WARN',
      projectIds: [membership.projectId],
      membershipIds: [membership.id],
      sponsorshipIds: [],
      detail: last
        ? `${membership.person.name} (${membership.homeOrganisation.name}) has recorded nothing on the project for ${idleDays} days; last on ${last.slice(0, 10)}.`
        : `${membership.person.name} (${membership.homeOrganisation.name}) has recorded nothing on the project in the ${idleDays} days since access began.`,
      remedy: 'Ask the sponsor whether the access is still needed; suspend it if not, or set an end date.',
    });
  }

  // Each funding the other's people.
  const all = sponsorships(platform).filter((sponsorship) => sponsorship.sponsorType === 'HOST_ORGANISATION' && sponsorshipInForce(sponsorship, now));
  const outward = new Map<string, { name: string; ids: string[]; projects: string[] }>();
  const inward = new Map<string, { ids: string[]; projects: string[] }>();
  for (const sponsorship of all) {
    const member = fundedMember(platform, sponsorship);
    const home = member?.homeOrganisation.tenantId;
    if (!member || !home || home === sponsorship.tenantId) continue;
    if (sponsorship.tenantId === tenantId) {
      const entry = outward.get(home) ?? { name: member.homeOrganisation.name, ids: [], projects: [] };
      outward.set(home, { ...entry, ids: [...entry.ids, sponsorship.id], projects: [...entry.projects, sponsorship.projectId] });
    } else if (home === tenantId) {
      const entry = inward.get(sponsorship.tenantId) ?? { ids: [], projects: [] };
      inward.set(sponsorship.tenantId, { ids: [...entry.ids, sponsorship.id], projects: [...entry.projects, sponsorship.projectId] });
    }
  }
  for (const [other, given] of outward) {
    const received = inward.get(other);
    if (!received) continue;
    findings.push({
      code: 'RECIPROCAL_SPONSORSHIP',
      severity: 'WARN',
      projectIds: [...new Set([...given.projects, ...received.projects])],
      membershipIds: [],
      sponsorshipIds: [...given.ids, ...received.ids],
      detail: `This organisation funds AI for ${given.ids.length} of ${given.name}'s people while ${given.name} funds AI for ${received.ids.length} of this organisation's. Each person runs on the other firm's wallet, outside their own organisation's limits.`,
      remedy: 'Ask each person\'s own organisation to fund them instead, or record why the arrangement is intended.',
    });
  }

  const order = { HIGH: 0, WARN: 1 } as const;
  findings.sort((a, b) => order[a.severity] - order[b.severity]);
  return {
    asAt: now.toISOString(),
    dormantAfterDays,
    checked: { memberships: memberships.length, sponsorships: all.filter((sponsorship) => sponsorship.tenantId === tenantId || fundedMember(platform, sponsorship)?.homeOrganisation.tenantId === tenantId).length },
    findings,
  };
}
