import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { createGateway } from '../src/api/gateway.ts';
import * as collection from '../src/billing/collection.ts';
import { requestSponsorship } from '../src/billing/sponsorship.ts';
import { crossOrganisationChecks } from '../src/domain/crossorgchecks.ts';
import * as invitation from '../src/domain/invitation.ts';
import * as structure from '../src/domain/structure.ts';
import { issueTokens } from '../src/identity/auth.ts';
import { checkBinding, enrolDevice, proofFor } from '../src/identity/devices.ts';
import type { Role } from '../src/identity/roles.ts';
import { Platform } from '../src/platform.ts';
import { authOf, seedDemoProject, type SeedResult } from '../src/seed.ts';

/**
 * The patterns across memberships and sponsorships that no one command sees:
 * a sign-in used from more machines than one person uses, one person claimed by
 * two organisations, external access nobody uses, and two firms funding each
 * other's people. Each built through the real commands, and each checked from
 * both sides where it has two.
 */

const DAY = 86_400_000;
let platform: Platform;
let seed: SeedResult;
let server: Server;
let base: string;
let host: { tenantId: string; projectId: string; second: string };
let abc: { tenantId: string; projectId: string; admin: string; pm: string };
let devAtHost: string;
let devMembership: string;

const codes = (tenantId: string, now = new Date()) => crossOrganisationChecks(platform, tenantId, now).findings.map((finding) => finding.code).sort();

function inviteAndAccept(auth: ReturnType<typeof authOf>, projectId: string, person: { name: string; email: string; roles: Role[]; organisation?: string }) {
  const ctx = platform.context(auth, projectId, { source: 'WEB' });
  const sent = invitation.inviteToProject(platform, ctx, {
    ...person,
    external: true,
    organisation: person.organisation ?? 'Named on the invitation',
    because: 'Appointed to the project for the works described in the enquiry.',
  });
  const accepted = invitation.acceptInvitation(platform, ctx, { invitationId: sent.invitationId });
  return { membershipId: sent.membershipId, userId: accepted.userId };
}

async function call(path: string, userId: string) {
  const auth = authOf(platform, userId);
  const token = issueTokens({ actorId: auth.actorId, tenantId: auth.tenantId, partyId: auth.partyId, roles: auth.roles, mfaSatisfied: true }).accessToken;
  const response = await fetch(`${base}${path}`, { headers: { Authorization: `Bearer ${token}` } });
  return { status: response.status, body: (await response.json()) as Record<string, unknown> };
}

before(async () => {
  platform = new Platform();
  collection.setCollector(collection.NO_PAYMENT_METHOD);
  seed = await seedDemoProject(platform);
  const gov = platform.context(seed.users.admin!.auth, `${seed.tenantId}-governance`, { source: 'WEB' });
  const source = platform.ledger.entitiesOfType('Project').find((record) => record.state.id === seed.projectId)!;
  const second = structure.createProject(gov, {
    portfolioId: String(source.state.portfolioId),
    name: 'Project Beta',
    sectorType: 'UTILITIES',
    assetType: 'Fixture',
    location: { continentCode: 'EU', countryCode: 'GB', city: 'Bury' },
    contractValueMinor: 50_000_000,
    currency: 'GBP',
    plannedStart: '2026-03-02',
    plannedCompletion: '2027-03-02',
  }).projectId;
  host = { tenantId: seed.tenantId, projectId: seed.projectId, second };

  const created = platform.createTenant({ legalName: 'ABC Engineering Ltd', jurisdiction: 'GB', defaultCurrency: 'GBP', tier: 'TEAM', package: 'CORE_PROJECT', enterpriseName: 'ABC Engineering' });
  const admin = platform.createUser({ tenantId: created.tenant.id, name: 'Adaeze Bello', email: 'admin@abc-engineering.example', roles: ['ENTERPRISE_ADMIN', 'OWNER'] });
  const pm = platform.createUser({ tenantId: created.tenant.id, name: 'Paul Mensah', email: 'pm@abc-engineering.example', roles: ['PM'] });
  platform.createUser({ tenantId: created.tenant.id, name: 'Dev Patel', email: 'dev@abc-engineering.example', roles: ['DESIGNER'] });
  platform.creditFromPayment({ tenantId: created.tenant.id, amountMinor: 50_000, method: 'CARD', reference: 'ABC-TOPUP-1', recordedBy: admin.id, source: 'OPERATOR' });
  const abcGov = platform.context(authOf(platform, admin.id), `${created.tenant.id}-governance`, { source: 'WEB' });
  const portfolioId = structure.createPortfolio(abcGov, { name: 'ABC jobs', enterpriseId: created.tenant.enterpriseId!, governanceModel: 'CENTRALISED', continentCode: 'EU' }).portfolioId;
  const abcProject = structure.createProject(abcGov, {
    portfolioId,
    name: 'ABC Bridge Deck',
    sectorType: 'TRANSPORT',
    assetType: 'Bridge',
    location: { continentCode: 'EU', countryCode: 'GB', city: 'Leeds' },
    contractValueMinor: 20_000_000,
    currency: 'GBP',
    plannedStart: '2026-03-02',
    plannedCompletion: '2027-03-02',
  }).projectId;
  abc = { tenantId: created.tenant.id, projectId: abcProject, admin: admin.id, pm: pm.id };

  const dev = inviteAndAccept(seed.users.pm!.auth, host.projectId, { name: 'Dev Patel', email: 'dev@abc-engineering.example', roles: ['DESIGNER'] });
  devAtHost = dev.userId;
  devMembership = dev.membershipId;

  server = createGateway(platform);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

after(() => server.close());

describe('cross-organisation checks', () => {
  it('raises nothing on an ordinary external appointment', () => {
    assert.deepEqual(codes(host.tenantId), []);
    assert.equal(crossOrganisationChecks(platform, host.tenantId).checked.memberships, 1);
  });

  it('raises access nobody has used once the window passes, and not before', () => {
    const later = new Date(Date.now() + 61 * DAY);
    const finding = crossOrganisationChecks(platform, host.tenantId, later).findings.find((entry) => entry.code === 'DORMANT_EXTERNAL_MEMBERSHIP');
    assert.ok(finding, 'sixty-one days on, nothing recorded');
    assert.deepEqual(finding.membershipIds, [devMembership]);
    assert.match(finding.detail, /Dev Patel \(ABC Engineering Ltd\) has recorded nothing/);
    assert.deepEqual(codes(host.tenantId, new Date(Date.now() + 59 * DAY)), [], 'inside the window');
  });

  it('raises a sign-in used from more machines than one person uses', () => {
    const seen = (label: string) => {
      const { device, deviceSecret } = enrolDevice({ actorId: devAtHost, tenantId: host.tenantId, label });
      const outcome = checkBinding({ tokenDeviceId: device.id, tokenId: `t-${label}`, presentedDeviceId: device.id, presentedProof: proofFor(deviceSecret, `t-${label}`) });
      assert.equal(outcome.ok, true);
    };
    seen('Dev laptop');
    seen('Dev phone');
    seen('Site tablet');
    assert.deepEqual(codes(host.tenantId), [], 'three machines is one person');
    seen('Office PC 4');
    const finding = crossOrganisationChecks(platform, host.tenantId).findings.find((entry) => entry.code === 'SHARED_IDENTITY');
    assert.ok(finding);
    assert.equal(finding.severity, 'HIGH');
    assert.match(finding.detail, /4 machines/);
  });

  it('raises one address brought on as belonging to two organisations', () => {
    inviteAndAccept(seed.users.pm!.auth, host.projectId, { name: 'Ola Consultant', email: 'ola@independent.example', roles: ['SUPERVISOR'], organisation: 'Independent Consulting' });
    assert.ok(!codes(host.tenantId).includes('PERSON_TWO_ORGANISATIONS'));
    inviteAndAccept(seed.users.pm!.auth, host.second, { name: 'Ola Consultant', email: 'ola@independent.example', roles: ['SUPERVISOR'], organisation: 'Other Firm Ltd' });
    const finding = crossOrganisationChecks(platform, host.tenantId).findings.find((entry) => entry.code === 'PERSON_TWO_ORGANISATIONS');
    assert.ok(finding);
    assert.match(finding.detail, /Independent Consulting and Other Firm Ltd/);
    assert.equal(finding.membershipIds.length, 2);
  });

  it('raises two firms funding each other’s people, from both sides, and only once both are in force', () => {
    // The host funds ABC's designer on the host's project.
    requestSponsorship(platform, platform.context(seed.users.admin!.auth, host.projectId, { source: 'WEB' }), { membershipId: devMembership, sponsorType: 'HOST_ORGANISATION', authorisationType: 'MONTHLY_ALLOWANCE', maximumMinor: 1_000, reason: 'Design checks on the host account this month' });
    assert.ok(!codes(host.tenantId).includes('RECIPROCAL_SPONSORSHIP'), 'one direction is a host courtesy');

    // ABC brings one of the host's people onto its own job, and funds them.
    const bim = inviteAndAccept(authOf(platform, abc.pm), abc.projectId, { name: 'Callum Frazer', email: 'bim@meridian.example', roles: ['BIM'] });
    requestSponsorship(platform, platform.context(authOf(platform, abc.admin), abc.projectId, { source: 'WEB' }), { membershipId: bim.membershipId, sponsorType: 'HOST_ORGANISATION', authorisationType: 'MONTHLY_ALLOWANCE', maximumMinor: 1_000, reason: 'Model coordination on the ABC account this month' });

    for (const [tenantId, other] of [[host.tenantId, 'ABC Engineering Ltd'], [abc.tenantId, 'Meridian']] as const) {
      const finding = crossOrganisationChecks(platform, tenantId).findings.find((entry) => entry.code === 'RECIPROCAL_SPONSORSHIP');
      assert.ok(finding, `seen from ${tenantId}`);
      assert.equal(finding.sponsorshipIds.length, 2);
      assert.ok(finding.detail.includes(other), finding.detail);
    }
  });

  it('is the administrator’s, refused to a guest and to a role that does not read the structure', async () => {
    const admin = await call('/v1/cross-organisation/checks', seed.users.admin!.auth.actorId);
    assert.equal(admin.status, 200);
    assert.ok((admin.body.findings as unknown[]).length >= 3);
    assert.equal((await call('/v1/cross-organisation/checks', devAtHost)).status, 403, 'the guest is one of the people it is about');
    assert.equal((await call('/v1/cross-organisation/checks', seed.users.qs!.auth.actorId)).status, 403, 'a QS does not read the structure');
  });
});
