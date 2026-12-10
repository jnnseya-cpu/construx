import assert from 'node:assert/strict';
import { createHash, randomUUID, X509Certificate } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { createServer, type Server as NetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { config } from '../src/config.ts';
import * as invitation from '../src/domain/invitation.ts';
import * as orgEmail from '../src/domain/orgemail.ts';
import * as structure from '../src/domain/structure.ts';
import * as supplychain from '../src/domain/supplychain.ts';
import * as agreements from '../src/domain/subcoord/agreements.ts';
import * as signing from '../src/domain/subcoord/agreementsigning.ts';
import * as board from '../src/domain/subcoord/board.ts';
import * as faces from '../src/domain/subcoord/interfaces.ts';
import * as packages from '../src/domain/subcoord/packages.ts';
import * as sponsorship from '../src/domain/subcoord/sponsorship.ts';
import type { EngineContext } from '../src/engines/context.ts';
import { EvidenceStore, hashBytes } from '../src/evidence/store.ts';
import { setIssuerProfile } from '../src/group/profile.ts';
import type { AuthContext } from '../src/identity/auth.ts';
import { recordBounceReport } from '../src/messaging/newsletter.ts';
import { entriesByCodePrefix } from '../src/notifications/outbox.ts';
import { Platform } from '../src/platform.ts';
import { authOf, seedDemoProject, type SeedResult } from '../src/seed.ts';
import { encodeGreyPng } from '../src/signing/handwritten.ts';
import { AgreementSeal, verifySeal } from '../src/signing/pades.ts';
import { beginRegistration, checkBoundEvidence, completeRegistration } from '../src/identity/passkeys.ts';
import { authenticator, padesBody, padesSign, qualifiedTrustService, sealIdentity } from './helpers.ts';
import { parseDetached, QualifiedTrust, signatureTimestamps } from '../src/signing/cades.ts';
import { zipEntries, zipEntryBytes } from '../src/evidence/zip.ts';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';

/**
 * Subcontract agreements, signed before start — the release tests of the
 * specification (§13.5), each against the real records: a package awarded to a
 * prequalified supplier, both organisations' main addresses verified through a
 * mail relay that answers like one, the PDF rendered and stored, the
 * signatures scanned and placed, the executed PDF sent twice.
 */

let platform: Platform;
let seed: SeedResult;
let project: string;
let commercial: AuthContext;
let approver: AuthContext;
let hostSigner: AuthContext;
let civils: string;
let voltline: string;
let PKG: string;
let sequence = 0;
const key = () => `ag-key-${++sequence}-${randomUUID()}`;
// A session signed in with its second factor just now, as a real token carries it (`aat`); a test that needs a stale one says so.
const ctxOf = (auth: AuthContext, version?: number): EngineContext => platform.context({ authenticatedAt: Date.now(), ...auth }, project, { source: 'WEB', ...(version === undefined ? {} : { expectedVersion: version }) });
const as = (who: string, version?: number) => ctxOf(seed.users[who]!.auth, version);
const v = (refType: string, id: string) => platform.ledger.get({ refType, refId: id })!.version;
const iso = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
const refused = async (fn: () => unknown, code: string) => {
  await assert.rejects(async () => fn(), (error: { code?: string; message?: string }) => {
    assert.equal(error.code, code, error.message ?? "");
    return true;
  });
};

// --- A mail relay that answers like one, and keeps what it was given -----------------
const received: Array<{ to: string; data: string }> = [];
let relay: NetServer;
let relayMode: 'OK' | 'DROP_AFTER_DATA' = 'OK';
const savedSmtp = { ...config.smtp };

function startRelay(): Promise<void> {
  relay = createServer((socket) => {
    let dataMode = false;
    let message = '';
    let to = '';
    socket.setEncoding('utf8');
    socket.write('220 test.construx ESMTP\r\n');
    socket.on('data', (chunk: string) => {
      if (dataMode) {
        message += chunk;
        if (message.includes('\r\n.\r\n')) {
          dataMode = false;
          received.push({ to, data: message.slice(0, message.indexOf('\r\n.\r\n')) });
          message = '';
          if (relayMode === 'DROP_AFTER_DATA') {
            socket.destroy();
            return;
          }
          socket.write('250 2.0.0 Ok: queued as TEST\r\n');
        }
        return;
      }
      for (const line of chunk.split('\r\n').filter(Boolean)) {
        const verb = line.split(' ')[0]?.toUpperCase();
        if (verb === 'EHLO') socket.write('250-test.construx\r\n250 SIZE 40960000\r\n');
        else if (verb === 'MAIL') socket.write('250 Ok\r\n');
        else if (verb === 'RCPT') {
          to = /<([^>]+)>/.exec(line)?.[1] ?? '';
          socket.write('250 Ok\r\n');
        } else if (verb === 'DATA') {
          dataMode = true;
          socket.write('354 End data with <CR><LF>.<CR><LF>\r\n');
        } else if (verb === 'QUIT') {
          socket.write('221 Bye\r\n');
          socket.end();
        } else socket.write('502 Unrecognised\r\n');
      }
    });
    socket.on('error', () => {});
  });
  return new Promise((resolve) => relay.listen(0, '127.0.0.1', resolve));
}

/** The verification link sent to an address, confirmed as the mailbox holder would. */
async function verify(subject: orgEmail.OrgSubject, address: string) {
  await orgEmail.requestVerification(platform, platform.context(seed.users.pm!.auth, `${seed.tenantId}-governance`, { source: 'WEB' }), subject);
  const mail = [...received].reverse().find((entry) => entry.to === address)!;
  const decoded = mail.data.replace(/=\r\n/g, '').replace(/=([0-9A-F]{2})/g, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  const token = /token=([^\s]+)/.exec(decoded)![1]!;
  orgEmail.confirmVerification(platform, decodeURIComponent(token));
}

/** The PDF attached to a message, as bytes. */
function attachmentOf(data: string): Buffer | undefined {
  const part = /Content-Type: application\/pdf[^]*?\r\n\r\n([A-Za-z0-9+/=\r\n]+?)\r\n--/.exec(data);
  return part ? Buffer.from(part[1]!.replace(/\r\n/g, ''), 'base64') : undefined;
}

async function held(label: string, contentType = 'application/pdf'): Promise<string> {
  const bytes = Buffer.from(`%PDF-1.4 ${label} ${randomUUID()}`);
  const hash = hashBytes(bytes);
  await platform.evidence.store(seed.tenantId, hash, bytes, contentType);
  return hash;
}

/** A handwritten signature, photographed: a dark stroke on uneven paper, with a GPS tag the platform must drop. */
function signaturePng(seedValue = 0): Buffer {
  const width = 600;
  const height = 240;
  const pixels = new Uint8Array(width * height);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const stroke = Math.abs(y - (120 + 40 * Math.sin((x + seedValue * 13) / 30))) < 3 && x > 100 && x < 500;
      pixels[y * width + x] = stroke ? 25 : 228 + ((x * 7 + y * 3) % 18);
    }
  }
  return encodeGreyPng(width, height, pixels);
}

function prequalify(supplierId: string) {
  return supplychain.prequalifySupplier(as('pm'), supplierId, {
    packageValueMinor: 1_000_000_00,
    identity: { companyNumber: '09876543', companyStatus: 'active', incorporatedOn: '2012-01-01', registeredAddress: 'Stafford, United Kingdom', sicCodes: ['43210'], vatNumber: 'GB123456789', utr: '1234567890', cisStatus: 'GROSS' },
    financial: { turnoverMinorByYear: [24_000_000_00, 22_000_000_00, 20_500_000_00], netAssetsMinor: 6_400_000_00, creditScore: 78, creditAgency: 'Creditsafe', accountsFiledUpToDate: true, accountsMadeUpTo: '2026-03-31' },
    insurances: [
      { type: 'PUBLIC_LIABILITY', insurer: 'Aviva', limitMinor: 1_000_000_000, expiresOn: '2027-12-31' },
      { type: 'EMPLOYERS_LIABILITY', insurer: 'Aviva', limitMinor: 1_000_000_000, expiresOn: '2027-12-31' },
      { type: 'PROFESSIONAL_INDEMNITY', insurer: 'Hiscox', limitMinor: 500_000_000, expiresOn: '2027-12-31' },
    ],
    safetyAccreditations: ['CHAS', 'NICEIC'],
    qualityAccreditations: ['ISO 9001', 'ISO 45001'],
    riddorLastThreeYears: 0,
    ramsCapability: { producesInHouse: true, sampleReviewed: true, sampleAcceptable: true },
    competenceCards: [{ scheme: 'ECS', holders: 20, earliestExpiry: '2028-01-31' }],
    training: [{ qualification: 'SMSTS', holders: 2, earliestExpiry: '2029-04-30' }],
    references: [{ clientName: 'National Grid', projectName: 'Substation B', valueMinor: 2_100_000_00, verified: true, rating: 5, completedOn: '2025-06-02' }],
    capacity: { maxPackageValueMinor: 9_000_000_00, maxConcurrentPackages: 4, labourByTrade: { ELECTRICAL: 20 }, subcontractedLabourPercent: 10, plant: [], mobilisationDays: 10 },
    dayRates: [],
    coverage: { regions: ['West Midlands'], countryCodes: ['GB'], maxTravelMiles: 60, officeLocations: ['Stafford'] },
    performance: { packagesCompleted: 4, onTimePercent: 90, defectsPerPackage: 0.3, disputes: 0 },
    complianceConfirmed: true,
    evidenceHash: createHash('sha256').update(`pqq-${supplierId}`).digest('hex'),
  } as never);
}

/** A package with two units the supplier executes, awarded to it. */
function awardedPackage(code: string, supplierId: string): string {
  const { packageId } = structure.createScopePackage(as('pm'), { name: `Package ${code}`, discipline: 'Electrical', scopeOfWorks: `${code} works`, inclusions: [], exclusions: [], acceptanceCriteria: [], estimatedValueMinor: 0, designResponsibility: 'CONTRACTOR' });
  packages.profilePackage(as('pm'), packageId, { code, trade: 'Electrical', ownerName: 'Priya Shah (PM)', locations: ['Substation A'] });
  packages.draftScope(as('pm'), packageId, { basedOn: 0, units: [
    { key: `${code}-PULL`, deliverable: 'HV cable pull', location: `Substation A / ${code} trench`, workType: 'INSTALL', acceptanceCriteria: ['Pulled without damage'] },
    { key: `${code}-JOINT`, deliverable: 'HV joints', location: `Substation A / ${code} trench`, workType: 'INSTALL', acceptanceCriteria: ['Jointed and tested'] },
  ] });
  packages.issueScope(as('pm'), packageId);
  for (const unit of ['PULL', 'JOINT']) packages.assignScope(as('pm'), { packageId, scopeKey: `${code}-${unit}`, role: 'EXECUTE', supplierId, primaryName: 'Kim Lowe', from: iso(-1) });
  packages.transitionPackage(as('pm', v('ScopePackage', packageId)), packageId, 'review', {}, key());
  packages.transitionPackage(ctxOf(commercial, v('ScopePackage', packageId)), packageId, 'award', { supplierId }, key());
  return packageId;
}

/** A supplier signatory appointed and bound through a signing-only invitation. */
async function supplierSignatory(supplierId: string, name: string, email: string) {
  const appointed = await signing.appointSignatory(platform, ctxOf(commercial), { supplierId, name, email, capacity: 'Director', evidenceHash: await held(`authority ${email}`) }, key());
  assert.equal(appointed.status, 'APPOINTED');
  const accepted = invitation.acceptInvitation(platform, as('pm'), { invitationId: appointed.invitationId! });
  assert.deepEqual(signing.bindSignatoryOnAcceptance(as('pm'), appointed.invitationId!, accepted.userId), { signatoryId: appointed.signatoryId });
  return { signatoryId: appointed.signatoryId, auth: authOf(platform, accepted.userId), userId: accepted.userId };
}

async function draft(packageIds: string[], supplierId: string, signatoryIds: string[], overrides: Partial<agreements.AgreementDraftInput> = {}) {
  return agreements.draftAgreement(platform, as('pm'), {
    supplierId,
    packageIds,
    form: { name: 'JCT Design and Build Sub-Contract', edition: '2016' },
    jurisdiction: 'ENGLAND_AND_WALES',
    executionProfile: 'SIMPLE_CONTRACT',
    amendments: ['Schedule of amendments rev B'],
    contractSumMinor: 250_000_00,
    vatBasis: 'Domestic reverse charge (CIS)',
    startOn: iso(7),
    finishOn: iso(180),
    sections: {
      CHANGES: { applicable: true, lines: ['Variations instructed by the contractor’s PM only, valued at the schedule of rates'] },
      DELIVERY: { applicable: true, lines: ['Site rules v4; CSCS for every operative; test sheets with each joint'] },
    },
    annexes: [
      { title: 'JCT DBSub/C 2016 conditions', kind: 'CONDITIONS', evidenceHash: await held('conditions'), precedence: 1 },
      { title: 'Schedule of amendments rev B', kind: 'AMENDMENTS', evidenceHash: await held('amendments'), precedence: 2 },
    ],
    hostSignatoryUserId: seed.users.owner!.id,
    hostCapacity: 'Managing Director',
    supplierSignatoryIds: signatoryIds,
    ...overrides,
  }, key());
}

/** Submitted by one person, issued by another. */
async function submitAndIssue(agreementId: string, version: number) {
  const id = `${agreementId}-v${version}`;
  agreements.reviewAgreement(as('pm', v('SubcontractAgreement', id)), agreementId, version, 'submit', {}, key());
  return agreements.issueAgreement(platform, ctxOf(commercial, v('SubcontractAgreement', id)), agreementId, version, key());
}

/** Open a session, upload the scan and sign. */
async function signAs(auth: AuthContext, agreementId: string, version: number, scanSeed = 0, signKey = key()) {
  const ctx = ctxOf(auth);
  const session = signing.openSigningSession(platform, ctx, agreementId, version);
  const upload = await signing.uploadSignature(platform, ctx, agreementId, version, { sessionId: session.sessionId, bytes: signaturePng(scanSeed) });
  return { session, upload, receipt: signing.signAgreement(platform, ctxOf(auth), agreementId, version, { signingSessionId: session.sessionId, artifactId: upload.artifactId, issuedPdfHash: session.pdfHash, consentTextVersion: session.consentTextVersion, consent: true }, signKey) };
}

const revision = (agreementId: string, version: number) => agreements.revisionOf(as('pm'), agreementId, version);
/** The rendered document a sealed PDF was made from: everything before the seal's incremental update. */
const revisionPdfUnsealed = (sealed: Buffer): Buffer => {
  const text = sealed.toString('latin1');
  const firstEof = text.indexOf('%%EOF\n') + '%%EOF\n'.length;
  return sealed.subarray(0, firstEof);
};
const container = (containerId: string) => platform.ledger.get({ refType: 'ContractContainer', refId: containerId })!.state as unknown as agreements.ContractContainer;
const blockedFor = (packageId: string, keys: string[]) => board.releaseCheck(as('pm'), packageId, keys).findings.filter((finding) => finding.code === 'AGREEMENT_NOT_EXECUTED');

// A qualified trust service the deployment trusts, and the serials it has revoked.
const qtsp = qualifiedTrustService({ crlUrl: 'http://crl.qtsp.example/ca.crl' });
const revokedSerials: Buffer[] = [];
let civilsSigner: Awaited<ReturnType<typeof supplierSignatory>>;
let voltSigner: Awaited<ReturnType<typeof supplierSignatory>>;

before(async () => {
  await startRelay();
  Object.assign(config.smtp, { host: '127.0.0.1', port: (relay.address() as { port: number }).port, requireTls: false, secure: false, user: '', pass: '' });
  const seal = sealIdentity();
  platform = new Platform(
    undefined,
    new EvidenceStore(join(mkdtempSync(join(tmpdir(), 'construx-agreements-')), 'store')),
    undefined,
    new AgreementSeal(seal.keyPem, seal.certPem),
    new QualifiedTrust(qtsp.anchorPem, async () => qtsp.crl(revokedSerials)),
  );
  seed = await seedDemoProject(platform);
  const gov = platform.context(seed.users.admin!.auth, `${seed.tenantId}-governance`, { source: 'WEB' });
  const portfolioId = String(platform.ledger.listByTenant(seed.tenantId, 'Portfolio')[0]!.state.id);
  project = structure.createProject(gov, { portfolioId, name: 'Substation C', sectorType: 'ENERGY', assetType: 'Substation', location: { continentCode: 'EU', countryCode: 'GB', city: 'Stafford' }, contractValueMinor: 2_000_000_00, currency: 'GBP', plannedStart: '2026-06-01', plannedCompletion: '2027-12-17', startingPhase: 'CONSTRUCTION', startingPhaseReason: 'Joins on site' }).projectId;
  commercial = authOf(platform, platform.createUser({ tenantId: seed.tenantId, name: 'Femi Okoro', email: 'commercial-ag@meridian.example', roles: ['COMMERCIAL_MANAGER'] }).id);
  approver = authOf(platform, platform.createUser({ tenantId: seed.tenantId, name: 'Ada Brooks', email: 'approver-ag@meridian.example', roles: ['COMMERCIAL_MANAGER'] }).id);
  hostSigner = seed.users.owner!.auth;
  platform.setModuleGrant({ moduleId: 'SUBCONTRACTOR_COORDINATION', tenantId: seed.tenantId, status: 'ACTIVE', reason: 'Agreements test', decidedBy: seed.users.operator!.id });
  platform.wallet(seed.tenantId).topUp(1_000_000, 'Agreements test');
  setIssuerProfile(platform, seed.users.admin!.auth, {
    issuer: { registeredName: 'Meridian Infrastructure Ltd', registrationNo: '01234567', contact: { phone: '', email: 'contracts@meridian.example', web: '' } },
    signatories: [{ userId: seed.users.owner!.id, title: 'Managing Director', documents: ['contract'] }],
  });
  civils = String(platform.ledger.listByTenant(seed.tenantId, 'Supplier').find((record) => record.state.partyId === 'SUP-NORTHSTONE')!.refId);
  voltline = supplychain.registerSupplier(as('qs'), { partyId: 'SUP-VOLTLINE-AG', legalName: 'Voltline Electrical Ltd', companyNumber: '07654321', trades: ['ELECTRICAL'], contactName: 'Contracts', contactEmail: 'contracts@voltline.example', countryCode: 'GB' }).supplierId;
  prequalify(voltline);
  civilsSigner = await supplierSignatory(civils, 'Dan Hale', 'dan.hale@northstone.example');
  voltSigner = await supplierSignatory(voltline, 'Kim Lowe', 'kim.lowe@voltline.example');
  PKG = awardedPackage('AGA', civils);
});

after(() => {
  Object.assign(config.smtp, savedSmtp);
  relay.close();
});

describe('§13.5 supplier accepts the invitation and tries to start without signing', () => {
  it('collaborates within its grant, and the start of its work is refused', async () => {
    const invited = sponsorship.sponsorSupplierPerson(platform, as('pm'), { supplierId: civils, name: 'site lead', email: 'site.lead@northstone.example', packageIds: [PKG], because: 'Runs the package on site for Northstone' }, key());
    sponsorship.assertAcceptanceFundable(as('pm'), invited.invitationId);
    const accepted = invitation.acceptInvitation(platform, as('pm'), { invitationId: invited.invitationId });
    sponsorship.activateSponsoredSeat(as('pm'), invited.invitationId, accepted.userId);
    const lead = authOf(platform, accepted.userId);
    // Collaboration: the package is theirs to see.
    assert.ok(board.myWork(ctxOf(lead)).packages.some((pkg) => pkg.code === 'AGA'));
    // The package does not mobilise and the work is not released.
    await refused(() => packages.transitionPackage(as('pm', v('ScopePackage', PKG)), PKG, 'mobilise', {}, key()), 'TRANSITION_BLOCKED');
    assert.throws(
      () => packages.transitionPackage(as('pm', v('ScopePackage', PKG)), PKG, 'mobilise', {}, key()),
      (error: { fieldErrors?: Array<{ message: string }> }) => error.fieldErrors!.some((item) => item.message.startsWith('AGREEMENT_NOT_EXECUTED')),
    );
    assert.deepEqual(blockedFor(PKG, ['AGA-PULL', 'AGA-JOINT']).map((finding) => finding.subject).sort(), ['AGA-JOINT', 'AGA-PULL']);
  });
});

let AGR = '';

describe('drafting, review and issue', () => {
  it('refuses to issue until both main addresses are verified, by the person who submitted it, or without conditions', async () => {
    const drafted = await draft([PKG], civils, [civilsSigner.signatoryId]);
    AGR = drafted.agreementId;
    assert.equal(drafted.reference, 'SA-0001');
    const findings = (await agreements.issueFindings(platform, as('pm'), revision(AGR, 1))).map((finding) => finding.code);
    assert.ok(findings.includes('RECIPIENT_UNVERIFIED'), findings.join(', '));

    await verify({ kind: 'HOST', tenantId: seed.tenantId }, 'contracts@meridian.example');
    const civilsAddress = String(platform.ledger.get({ refType: 'Supplier', refId: civils })!.state.contactEmail);
    await verify({ kind: 'SUPPLIER', tenantId: seed.tenantId, supplierId: civils }, civilsAddress);
    await verify({ kind: 'SUPPLIER', tenantId: seed.tenantId, supplierId: voltline }, 'contracts@voltline.example');
    assert.deepEqual(await agreements.issueFindings(platform, as('pm'), revision(AGR, 1)), []);

    agreements.reviewAgreement(as('pm', v('SubcontractAgreement', `${AGR}-v1`)), AGR, 1, 'submit', {}, key());
    await refused(() => agreements.issueAgreement(platform, as('pm', v('SubcontractAgreement', `${AGR}-v1`)), AGR, 1, key()), 'ISSUE_BLOCKED');
    const issued = await agreements.issueAgreement(platform, ctxOf(commercial, v('SubcontractAgreement', `${AGR}-v1`)), AGR, 1, key());
    assert.equal(issued.status, 'ISSUED_FOR_SIGNATURE');
    const record = revision(AGR, 1);
    assert.equal(record.slots.length, 2);
    assert.equal(record.issued!.fields.length, 2);
    assert.ok(record.issued!.pages >= 2);
    assert.deepEqual(record.coverage[0]!.units.map((unit) => unit.key).sort(), ['AGA-JOINT', 'AGA-PULL']);
    assert.equal(record.recipients!.supplier.address, civilsAddress);
    // The PDF and the snapshot are held, and listed only to somebody who may read awards.
    assert.ok(await platform.evidence.holds(seed.tenantId, issued.pdfHash));
    const pdf = await signing.agreementPdf(platform, ctxOf(civilsSigner.auth), AGR, 1, 'issued');
    assert.equal(hashBytes(pdf.bytes), issued.pdfHash);
    assert.match(pdf.bytes.subarray(0, 8).toString('latin1'), /^%PDF-/);
  });

  it('refuses a draft without the conditions of contract, and a deed is routed outside the platform', async () => {
    const pkg = awardedPackage('AGB', voltline);
    const noTerms = await draft([pkg], voltline, [voltSigner.signatoryId], { annexes: [{ title: 'Schedule only', kind: 'AMENDMENTS', evidenceHash: await held('schedule'), precedence: 1 }] });
    const codes = (await agreements.issueFindings(platform, as('pm'), revision(noTerms.agreementId, 1))).map((finding) => finding.code);
    assert.deepEqual(codes, ['CONDITIONS_MISSING']);
    agreements.voidAgreement(ctxOf(commercial, v('SubcontractAgreement', `${noTerms.agreementId}-v1`)), noTerms.agreementId, 1, { reason: 'Drafted without the conditions' }, key());
    assert.equal(revision(noTerms.agreementId, 1).status, 'VOID');
  });
});

describe('§13.5 checked consent with a verified scan and the correct revision', () => {
  it('refuses without consent, on another PDF, without a fresh verification, and with another person’s scan', async () => {
    const ctx = ctxOf(civilsSigner.auth);
    const session = signing.openSigningSession(platform, ctx, AGR, 1);
    assert.match(session.consentText, /I am authorised to sign for Northstone Civils Ltd\. By ticking this box/);
    const upload = await signing.uploadSignature(platform, ctx, AGR, 1, { sessionId: session.sessionId, bytes: signaturePng() });
    assert.equal(upload.scanState, 'NOT_SCANNED');
    assert.match(upload.preview!, /^data:image\/png;base64,/);
    const base = { signingSessionId: session.sessionId, artifactId: upload.artifactId, issuedPdfHash: session.pdfHash, consentTextVersion: session.consentTextVersion };
    await refused(() => signing.signAgreement(platform, ctxOf(civilsSigner.auth), AGR, 1, { ...base, consent: false }, key()), 'SIGNING_CONSENT_REQUIRED');
    await refused(() => signing.signAgreement(platform, ctxOf(civilsSigner.auth), AGR, 1, { ...base, issuedPdfHash: `sha256:${'0'.repeat(64)}`, consent: true }, key()), 'AGREEMENT_REVISION_STALE');
    await refused(() => signing.signAgreement(platform, ctxOf(civilsSigner.auth), AGR, 1, { ...base, consentTextVersion: 'OLD', consent: true }, key()), 'SIGNING_CONSENT_REQUIRED');
    const stale = { ...civilsSigner.auth, authenticatedAt: Date.now() - 60 * 60_000, tokenId: `stale-${randomUUID()}` };
    await refused(() => signing.signAgreement(platform, ctxOf(stale), AGR, 1, { ...base, consent: true }, key()), 'STEP_UP_REQUIRED');
    // The host signatory's own scan, offered by the supplier: not acknowledged to exist.
    const hostSession = signing.openSigningSession(platform, ctxOf(hostSigner), AGR, 1);
    const hostScan = await signing.uploadSignature(platform, ctxOf(hostSigner), AGR, 1, { sessionId: hostSession.sessionId, bytes: signaturePng(3) });
    await refused(() => signing.signAgreement(platform, ctxOf(civilsSigner.auth), AGR, 1, { ...base, artifactId: hostScan.artifactId, consent: true }, key()), 'SIGNATURE_ARTIFACT_NOT_FOUND');
    // The wrong supplier's signatory is told there is no such agreement.
    await refused(() => signing.openSigningSession(platform, ctxOf(voltSigner.auth), AGR, 1), 'AGREEMENT_NOT_FOUND');
    await refused(() => signing.agreementPdf(platform, ctxOf(voltSigner.auth), AGR, 1, 'issued'), 'AGREEMENT_NOT_FOUND');
    assert.equal(revision(AGR, 1).signatures.length, 0, 'no refusal placed anything');
    assert.equal(revision(AGR, 1).status, 'ISSUED_FOR_SIGNATURE');
  });

  it('places exactly one signature, in the supplier’s field, with name, capacity and time — and a replay returns the same receipt', async () => {
    const signKey = key();
    const first = await signAs(civilsSigner.auth, AGR, 1, 0, signKey);
    assert.equal(first.receipt.status, 'PARTIALLY_SIGNED');
    assert.equal(first.receipt.slotId, 'SUPPLIER-1');
    assert.equal(first.receipt.name, 'Dan Hale');
    assert.equal(first.receipt.capacity, 'Director');
    // Busy network: the checkbox request arrives again with the same key.
    const replay = signing.signAgreement(platform, ctxOf(civilsSigner.auth), AGR, 1, { signingSessionId: first.session.sessionId, artifactId: first.upload.artifactId, issuedPdfHash: first.session.pdfHash, consentTextVersion: first.session.consentTextVersion, consent: true }, signKey);
    assert.equal(replay.replayed, true);
    assert.equal(replay.receiptId, first.receipt.receiptId);
    assert.equal(replay.signedAt, first.receipt.signedAt);
    const record = revision(AGR, 1);
    assert.equal(record.signatures.length, 1);
    assert.equal(record.signatures[0]!.party, 'SUPPLIER');
    assert.equal(record.signatures[0]!.signedPdfBasisHash, record.issued!.pdfHash);
    assert.equal(record.signatures[0]!.consentTextVersion, agreements.CONSENT_TEXT_VERSION);
    // A second signature in the same slot under another key is refused.
    await refused(() => signAs(civilsSigner.auth, AGR, 1, 1), 'SIGNATURE_ALREADY_RECORDED');
    // The other party's view shows that it was given, never the image.
    const hostView = signing.agreementView(platform, ctxOf(hostSigner), AGR, 1) as { slots: Array<{ slotId: string; signed: unknown }> };
    assert.ok(hostView.slots.find((slot) => slot.slotId === 'SUPPLIER-1')!.signed);
    assert.ok(!JSON.stringify(hostView).includes('base64'));
    // Not executed yet: still no start.
    assert.equal(blockedFor(PKG, ['AGA-PULL']).length, 1);
  });
});

describe('§13.5 both parties sign but PDF generation fails, then the worker recovers', () => {
  it('stays FINALISING with the failure on the record — no release, no e-mail — and the sweep executes it once', async () => {
    const sent = received.length;
    const last = await signAs(hostSigner, AGR, 1, 5);
    assert.equal(last.receipt.status, 'FINALISING');
    const failed = await signing.finaliseAgreement(platform, { tenantId: seed.tenantId, projectId: project, id: `${AGR}-v1` }, { render: () => { throw new Error('PDF worker out of memory'); } });
    assert.equal(failed.executed, false);
    const record = revision(AGR, 1);
    assert.equal(record.status, 'FINALISING');
    assert.equal(record.finalisation!.lastError, 'PDF worker out of memory');
    assert.equal(record.deliveries.length, 0);
    assert.equal(received.length, sent, 'no e-mail for an unexecuted agreement');
    assert.equal(blockedFor(PKG, ['AGA-PULL']).length, 1, 'no release');
    assert.ok(board.exceptionBoard(as('pm')).exceptions.some((row) => row.rule === 'AGREEMENT_FINALISATION_FAILED'));

    // The worker crashed before anything else; recovery is the sweep, run twice.
    await signing.sweepAgreements(platform, { projectId: project });
    await signing.sweepAgreements(platform, { projectId: project });
    const executed = revision(AGR, 1);
    assert.equal(executed.status, 'EXECUTED');
    assert.equal(executed.signatures.length, 2, 'both signatures persist once');
    assert.equal(executed.deliveries.length, 2, 'two recipient jobs');
    assert.ok(executed.deliveries.every((delivery) => delivery.status === 'SENT' && delivery.attempts.length === 1));
    assert.equal(platform.ledger.list(project, 'EvidenceItem').filter((item) => item.state.type === 'SUBCONTRACT_AGREEMENT_EXECUTED' && item.state.hash === executed.final!.pdfHash).length, 1, 'one final PDF');
    // Every field filled, where the issued rendition put it.
    assert.equal(executed.final!.pages, executed.issued!.pages);
    assert.deepEqual(executed.final!.manifest.signatures.map((entry) => entry.slotId).sort(), ['HOST-1', 'SUPPLIER-1']);
  });

  it('sends the identical executed PDF to both verified main addresses, and the work is released', async () => {
    const executed = revision(AGR, 1);
    const mails = received.filter((entry) => attachmentOf(entry.data)).slice(-2);
    assert.deepEqual(mails.map((mail) => mail.to).sort(), ['contracts@meridian.example', executed.recipients!.supplier.address].sort());
    for (const mail of mails) assert.equal(hashBytes(attachmentOf(mail.data)!), executed.final!.pdfHash);
    const pdf = await signing.agreementPdf(platform, ctxOf(civilsSigner.auth), AGR, 1, 'executed');
    assert.equal(hashBytes(pdf.bytes), executed.final!.pdfHash);
    // Sealed, as every executed PDF is where a seal is configured, and the seal checks from the file alone.
    const sealCheck = verifySeal(pdf.bytes);
    assert.equal(sealCheck.valid, true, JSON.stringify(sealCheck));
    assert.equal(sealCheck.fingerprint256, executed.final!.seal!.fingerprint256);
    assert.equal(executed.final!.seal!.selfSigned, true);
    // The two signature images are in the final PDF and not in the issued one.
    const issued = await signing.agreementPdf(platform, ctxOf(civilsSigner.auth), AGR, 1, 'issued');
    assert.equal((pdf.bytes.toString('latin1').match(/\/Sg\d+ Do/g) ?? []).length, 2);
    assert.equal((issued.bytes.toString('latin1').match(/\/Sg\d+ Do/g) ?? []).length, 0);
    assert.deepEqual(blockedFor(PKG, ['AGA-PULL', 'AGA-JOINT']), []);
    packages.transitionPackage(as('pm', v('ScopePackage', PKG)), PKG, 'mobilise', {}, key());
  });
});

describe('§13.5 final PDF succeeds and one mailbox bounces', () => {
  it('keeps the execution, marks only that recipient, and resends only it after the address is verified again', async () => {
    const before = revision(AGR, 1);
    const supplierDelivery = before.deliveries.find((delivery) => delivery.party === 'SUPPLIER')!;
    const messageId = supplierDelivery.attempts.at(-1)!.messageId;
    const dsn = [
      'From: MAILER-DAEMON@relay.example',
      'Content-Type: multipart/report; report-type=delivery-status; boundary="b"',
      'MIME-Version: 1.0',
      '',
      '--b',
      'Content-Type: message/delivery-status',
      '',
      'Reporting-MTA: dns; relay.example',
      '',
      `Final-Recipient: rfc822; ${supplierDelivery.address}`,
      'Action: failed',
      'Status: 5.1.1',
      'Diagnostic-Code: smtp; 550 5.1.1 mailbox unknown',
      '',
      '--b',
      'Content-Type: text/rfc822-headers',
      '',
      `Message-ID: <${messageId}@construxvg.com>`,
      '',
      '--b--',
      '',
    ].join('\r\n');
    const report = recordBounceReport(platform, Buffer.from(dsn));
    assert.equal(report.outcomes[0]!.outcome, 'RECORDED');
    const bounced = revision(AGR, 1);
    assert.equal(bounced.status, 'EXECUTED');
    assert.equal(bounced.deliveries.find((delivery) => delivery.party === 'SUPPLIER')!.status, 'BOUNCED');
    assert.equal(bounced.deliveries.find((delivery) => delivery.party === 'HOST')!.status, 'SENT');
    assert.ok(board.exceptionBoard(as('pm')).exceptions.some((row) => row.rule === 'AGREEMENT_DELIVERY_FAILED'));

    // Not before the address is corrected and verified.
    await refused(() => signing.retryDelivery(platform, as('pm'), AGR, 1, supplierDelivery.deliveryId, { reason: 'Mailbox gone' }), 'RECIPIENT_NOT_CORRECTED');
    supplychain.updateSupplierContact(platform.context(seed.users.pm!.auth, `${seed.tenantId}-governance`, { source: 'WEB' }), civils, { contactEmail: 'legal@northstone.example' });
    await refused(() => signing.retryDelivery(platform, as('pm'), AGR, 1, supplierDelivery.deliveryId, { reason: 'Mailbox gone' }), 'RECIPIENT_UNVERIFIED');
    await verify({ kind: 'SUPPLIER', tenantId: seed.tenantId, supplierId: civils }, 'legal@northstone.example');
    const hostAttempts = bounced.deliveries.find((delivery) => delivery.party === 'HOST')!.attempts.length;
    const retried = await signing.retryDelivery(platform, as('pm'), AGR, 1, supplierDelivery.deliveryId, { reason: 'Corrected to the legal mailbox' });
    assert.equal(retried.status, 'SENT');
    assert.equal(retried.address, 'legal@northstone.example');
    const after = revision(AGR, 1);
    assert.equal(after.deliveries.find((delivery) => delivery.party === 'HOST')!.attempts.length, hostAttempts, 'the other recipient is not sent again');
    assert.equal(after.recipients!.supplier.address, 'legal@northstone.example', 'the recipient snapshot refreshed on the record');
    const resent = received.at(-1)!;
    assert.equal(resent.to, 'legal@northstone.example');
    assert.equal(hashBytes(attachmentOf(resent.data)!), after.final!.pdfHash, 'the same final hash');
  });

  it('holds a message the relay took and never confirmed until a person reconciles it', async () => {
    const supplierDelivery = revision(AGR, 1).deliveries.find((delivery) => delivery.party === 'SUPPLIER')!;
    relayMode = 'DROP_AFTER_DATA';
    try {
      // Bounce it again so it may be retried, then the relay drops the line after the body.
      const record = revision(AGR, 1);
      platform.ledger.commit({ tenantId: seed.tenantId, projectId: project, actor: { refType: 'User', refId: 'fixture' }, source: 'SYSTEM', correlationId: `fixture-${randomUUID()}`, eventType: 'AGREEMENT_DELIVERY_FAILED', entity: { refType: 'SubcontractAgreement', refId: record.id }, nextState: { ...(platform.ledger.get({ refType: 'SubcontractAgreement', refId: record.id })!.state), deliveries: record.deliveries.map((delivery) => (delivery.deliveryId === supplierDelivery.deliveryId ? { ...delivery, status: 'FAILED' } : delivery)) } });
      const outcome = await signing.retryDelivery(platform, as('pm'), AGR, 1, supplierDelivery.deliveryId, { reason: 'Relay outage this morning' });
      assert.equal(outcome.status, 'AMBIGUOUS');
    } finally {
      relayMode = 'OK';
    }
    await refused(() => signing.retryDelivery(platform, as('pm'), AGR, 1, supplierDelivery.deliveryId, { reason: 'Try again' }), 'DELIVERY_NEEDS_RECONCILIATION');
    assert.equal(signing.reconcileDelivery(as('pm'), AGR, 1, supplierDelivery.deliveryId, { decision: 'DELIVERED', reason: 'Northstone confirmed receipt by phone' }).status, 'SENT');
  });
});

describe('§13.5 two signatories act concurrently and the worker crashes', () => {
  it('keeps both signatures once, makes one final PDF and two recipient jobs after recovery', async () => {
    const pkg = awardedPackage('AGC', voltline);
    const drafted = await draft([pkg], voltline, [voltSigner.signatoryId]);
    await submitAndIssue(drafted.agreementId, 1);
    // Both sign "at once": two commands against the chain, one after the other, nothing finalised (the worker is down).
    const [a, b] = await Promise.all([signAs(voltSigner.auth, drafted.agreementId, 1, 7), signAs(hostSigner, drafted.agreementId, 1, 8)]);
    assert.deepEqual([a.receipt.status, b.receipt.status].sort(), ['FINALISING', 'PARTIALLY_SIGNED']);
    assert.equal(revision(drafted.agreementId, 1).status, 'FINALISING');
    await Promise.all([signing.sweepAgreements(platform, { projectId: project }), signing.sweepAgreements(platform, { projectId: project })]);
    const executed = revision(drafted.agreementId, 1);
    assert.equal(executed.status, 'EXECUTED');
    assert.equal(executed.signatures.length, 2);
    assert.equal(executed.deliveries.length, 2);
    assert.ok(executed.deliveries.every((delivery) => delivery.attempts.length === 1));
    assert.equal(platform.ledger.list(project, 'EvidenceItem').filter((item) => item.state.type === 'SUBCONTRACT_AGREEMENT_EXECUTED' && item.state.hash === executed.final!.pdfHash).length, 1);
  });
});

describe('§13.5 terms change after the first party signs', () => {
  it('supersedes the pending revision, keeps its evidence, and needs fresh signatures on the replacement', async () => {
    const pkg = awardedPackage('AGD', voltline);
    const drafted = await draft([pkg], voltline, [voltSigner.signatoryId]);
    await submitAndIssue(drafted.agreementId, 1);
    const first = await signAs(voltSigner.auth, drafted.agreementId, 1, 9);
    assert.equal(first.receipt.status, 'PARTIALLY_SIGNED');
    const revised = agreements.reviseAgreement(as('pm', v('SubcontractAgreement', `${drafted.agreementId}-v1`)), drafted.agreementId, 1, { reason: 'Contract sum corrected after a query' }, key());
    assert.equal(revised.version, 2);
    const old = revision(drafted.agreementId, 1);
    assert.equal(old.status, 'SUPERSEDED');
    assert.equal(old.signatures.length, 1, 'the old evidence is preserved');
    // Further signing on the inactive revision is blocked.
    await refused(() => signAs(hostSigner, drafted.agreementId, 1, 10), 'AGREEMENT_REVISION_STALE');
    const replacement = revision(drafted.agreementId, 2);
    assert.equal(replacement.status, 'DRAFT');
    assert.equal(replacement.signatures.length, 0);
    await submitAndIssue(drafted.agreementId, 2);
    await signAs(voltSigner.auth, drafted.agreementId, 2, 11);
    await signAs(hostSigner, drafted.agreementId, 2, 12);
    assert.equal((await signing.finaliseAgreement(platform, { tenantId: seed.tenantId, projectId: project, id: `${drafted.agreementId}-v2` })).executed, true);
    assert.equal(revision(drafted.agreementId, 2).status, 'EXECUTED');
    assert.equal(revision(drafted.agreementId, 1).status, 'SUPERSEDED');
  });
});

describe('§13.5 wrong supplier, revoked authority or another person’s scan', () => {
  it('is denied without exposing the record and without touching the PDF', async () => {
    const pkg = awardedPackage('AGE', voltline);
    const second = await supplierSignatory(voltline, 'Sam Price', 'sam.price@voltline.example');
    const drafted = await draft([pkg], voltline, [second.signatoryId]);
    await submitAndIssue(drafted.agreementId, 1);
    const ctx = ctxOf(second.auth);
    const session = signing.openSigningSession(platform, ctx, drafted.agreementId, 1);
    const upload = await signing.uploadSignature(platform, ctx, drafted.agreementId, 1, { sessionId: session.sessionId, bytes: signaturePng(13) });
    const before = revision(drafted.agreementId, 1);
    signing.revokeSignatory(ctxOf(commercial), second.signatoryId, { reason: 'Left the company last Friday' });
    await refused(() => signing.signAgreement(platform, ctxOf(second.auth), drafted.agreementId, 1, { signingSessionId: session.sessionId, artifactId: upload.artifactId, issuedPdfHash: session.pdfHash, consentTextVersion: session.consentTextVersion, consent: true }, key()), 'SIGNATORY_NOT_AUTHORISED');
    // Another supplier's signatory: not acknowledged.
    await refused(() => signing.signAgreement(platform, ctxOf(civilsSigner.auth), drafted.agreementId, 1, { signingSessionId: session.sessionId, artifactId: upload.artifactId, issuedPdfHash: session.pdfHash, consentTextVersion: session.consentTextVersion, consent: true }, key()), 'AGREEMENT_NOT_FOUND');
    const after = revision(drafted.agreementId, 1);
    assert.equal(after.signatures.length, 0);
    assert.equal(after.issued!.pdfHash, before.issued!.pdfHash);
    assert.equal(after.status, 'ISSUED_FOR_SIGNATURE');
    // Issuing with a revoked signatory is refused too.
    assert.ok((await agreements.issueFindings(platform, as('pm'), after)).some((finding) => finding.code === 'SIGNATORY_NOT_AUTHORISED'));
  });
});

describe('§13.5 new package, replacement supplier or changed award scope lacks coverage', () => {
  it('blocks the start of the changed unit only, keeps the rest released, and keeps the history', async () => {
    // AGA executed covering both units; change one of them.
    packages.draftScope(as('pm'), PKG, { basedOn: 1, units: [
      { key: 'AGA-PULL', deliverable: 'HV cable pull', location: 'Substation A / AGA trench', workType: 'INSTALL', acceptanceCriteria: ['Pulled without damage'] },
      { key: 'AGA-JOINT', deliverable: 'HV joints and terminations', location: 'Substation A / AGA trench', workType: 'INSTALL', acceptanceCriteria: ['Jointed and tested'] },
    ] });
    packages.issueScope(as('pm'), PKG);
    const blocked = blockedFor(PKG, ['AGA-PULL', 'AGA-JOINT']);
    assert.deepEqual(blocked.map((finding) => finding.subject), ['AGA-JOINT']);
    assert.match(blocked[0]!.message, /has changed since SA-0001 revision 1 was executed/);
    assert.equal(revision(AGR, 1).status, 'EXECUTED', 'the executed terms stay as they were');
  });

  it('a disputed agreement stops the start of work already released until restored by somebody else', async () => {
    packages.transitionPackage(as('pm', v('ScopePackage', PKG)), PKG, 'activate', {}, key());
    const released = faces.releaseWorkfront(as('pm'), { packageId: PKG, scopeKeys: ['AGA-PULL'], location: 'Trench T1' }, key());
    agreements.disputeCoverage(ctxOf(commercial), AGR, 1, { reason: 'Northstone disputes the retention clause' });
    await refused(() => faces.reportWorkStarted(as('pm'), released.releaseId), 'AGREEMENT_NOT_EXECUTED');
    await refused(() => agreements.restoreCoverage(ctxOf(commercial), AGR, 1, { reason: 'Resolved at the meeting' }), 'APPROVER_REQUIRED');
    agreements.restoreCoverage(ctxOf(approver), AGR, 1, { reason: 'Retention clause agreed in writing' });
    assert.deepEqual(faces.reportWorkStarted(as('pm'), released.releaseId), { releaseId: released.releaseId, started: true });
  });
});

describe('§13.5 deed or another form with unsupported formalities', () => {
  it('needs the approved alternative route and held evidence before release', async () => {
    const pkg = awardedPackage('AGF', voltline);
    const drafted = await draft([pkg], voltline, [voltSigner.signatoryId], { executionProfile: 'DEED' });
    const codes = (await agreements.issueFindings(platform, as('pm'), revision(drafted.agreementId, 1))).map((finding) => finding.code);
    assert.deepEqual(codes, ['ROUTE_NOT_ELECTRONIC']);
    agreements.reviewAgreement(as('pm', v('SubcontractAgreement', `${drafted.agreementId}-v1`)), drafted.agreementId, 1, 'submit', {}, key());
    await refused(() => agreements.issueAgreement(platform, ctxOf(commercial, v('SubcontractAgreement', `${drafted.agreementId}-v1`)), drafted.agreementId, 1, key()), 'ISSUE_BLOCKED');
    // Recorded by naming the file (the bytes follow the record), verified by somebody else once the file is held.
    const deed = Buffer.from(`%PDF-1.4 deed executed ${randomUUID()}`);
    const evidenceHash = hashBytes(deed);
    const recorded = agreements.recordExecutedInstrument(platform, as('pm'), { route: 'ALTERNATIVE', agreementId: drafted.agreementId, version: 1, evidenceHash, executedOn: iso(-1), note: 'Executed as a deed, witnessed, delivered on 9 December' }, key());
    assert.equal(recorded.status, 'REVIEW');
    assert.equal(blockedFor(pkg, ['AGF-PULL']).length, 1, 'recorded is not executed');
    await refused(() => agreements.verifyExecutedInstrument(platform, as('pm'), drafted.agreementId, 1, { note: 'I recorded it and I approve it' }), 'APPROVER_REQUIRED');
    await refused(() => agreements.verifyExecutedInstrument(platform, ctxOf(commercial), drafted.agreementId, 1, { note: 'Nothing to read yet' }), 'INSTRUMENT_NOT_HELD');
    await platform.evidence.store(seed.tenantId, evidenceHash, deed, 'application/pdf');
    assert.equal((await agreements.verifyExecutedInstrument(platform, ctxOf(commercial), drafted.agreementId, 1, { note: 'Read the deed: attested and dated' })).status, 'EXECUTED');
    assert.equal(revision(drafted.agreementId, 1).route, 'ALTERNATIVE');
    assert.deepEqual(blockedFor(pkg, ['AGF-PULL', 'AGF-JOINT']), []);
    // Filed in the CDE's contracts area as it is verified, holding the deed itself.
    const filed = container(revision(drafted.agreementId, 1).filed!.containerId);
    assert.equal(filed.state, 'PUBLISHED');
    assert.equal(filed.executedVia, 'OUTSIDE_PLATFORM');
    assert.equal(filed.fileHash, evidenceHash);
  });
});

describe('the CDE’s contracts area', () => {
  it('files each executed revision as a published container, and a new executed revision supersedes it', async () => {
    const pkg = awardedPackage('AGK', voltline);
    const drafted = await draft([pkg], voltline, [voltSigner.signatoryId]);
    const id = drafted.agreementId;
    await submitAndIssue(id, 1);
    await signAs(voltSigner.auth, id, 1, 31);
    await signAs(hostSigner, id, 1, 32);
    assert.equal((await signing.finaliseAgreement(platform, { tenantId: seed.tenantId, projectId: project, id: `${id}-v1` })).executed, true);
    const first = revision(id, 1);
    assert.equal(first.status, 'EXECUTED');
    const one = container(first.filed!.containerId);
    assert.equal(one.state, 'PUBLISHED');
    assert.equal(one.kind, 'CONTRACT');
    assert.equal(one.reference, first.reference);
    assert.equal(one.revision, 1);
    assert.equal(one.executedVia, 'PLATFORM');
    assert.equal(one.fileHash, first.final!.pdfHash, 'the container holds the executed PDF itself');
    assert.deepEqual(one.contents.map((entry) => entry.hash), [first.final!.pdfHash, ...first.annexes.map((annex) => annex.evidenceHash)]);
    assert.ok(await platform.evidence.holds(seed.tenantId, one.fileHash));

    // Varied after execution: the new revision, once executed, supersedes the filed one in the same act.
    agreements.reviseAgreement(as('pm', v('SubcontractAgreement', `${id}-v1`)), id, 1, { reason: 'Programme dates moved by agreement' }, key());
    assert.equal(container(one.containerId).state, 'PUBLISHED', 'still the current contract while the variation is unsigned');
    await submitAndIssue(id, 2);
    await signAs(voltSigner.auth, id, 2, 33);
    await signAs(hostSigner, id, 2, 34);
    assert.equal((await signing.finaliseAgreement(platform, { tenantId: seed.tenantId, projectId: project, id: `${id}-v2` })).executed, true);
    const superseded = container(one.containerId);
    assert.equal(superseded.state, 'SUPERSEDED');
    assert.equal(superseded.supersededByRevision, 2);
    const two = container(revision(id, 2).filed!.containerId);
    assert.equal(two.state, 'PUBLISHED');
    assert.equal(two.revision, 2);
    assert.equal(revision(id, 1).status, 'SUPERSEDED');
  });

  it('shows the area to award readers and each supplier only its own, and refuses the design roles', async () => {
    const host = agreements.contractRegister(ctxOf(commercial));
    assert.equal(host.viewer, 'HOST');
    assert.ok(host.contracts.some((entry) => entry.supplierId === voltline) && host.contracts.some((entry) => entry.supplierId === civils));
    const volt = agreements.contractRegister(ctxOf(voltSigner.auth));
    assert.equal(volt.viewer, 'SUPPLIER');
    assert.ok(volt.contracts.length > 0);
    assert.ok(volt.contracts.every((entry) => entry.supplierId === voltline), 'only its own');
    const north = agreements.contractRegister(ctxOf(civilsSigner.auth));
    assert.ok(north.contracts.length > 0 && north.contracts.every((entry) => entry.supplierId === civils));
    for (const who of ['designer', 'bim', 'safety']) {
      await assert.rejects(async () => agreements.contractRegister(as(who)), (error: { status?: number }) => error.status === 403, who);
    }
    // And the design register every trade reads still holds no contract.
    assert.ok(!JSON.stringify(platform.ledger.list(project, 'InformationContainer').map((record) => record.state)).includes('AGR-'));
  });
});

describe('advanced electronic signatures', () => {
  let counter = 10;
  const devices = new Map<string, ReturnType<typeof authenticator>>();
  const enrol = (auth: AuthContext) => {
    const key = authenticator({ credentialId: `credential-${auth.actorId}`.padEnd(32, '0') });
    const user = platform.user(auth.actorId);
    completeRegistration({ actorId: auth.actorId, tenantId: auth.tenantId, label: 'Phone', ...key.register(beginRegistration({ actorId: auth.actorId, email: user.email, displayName: user.name }).challenge) });
    devices.set(auth.actorId, key);
  };
  /** Session, scan, the passkey challenge, the authenticator's answer (optionally changed), and the signature. */
  async function signAdvanced(auth: AuthContext, agreementId: string, version: number, options: { flags?: number; device?: string; binding?: (text: string) => string; passkey?: boolean } = {}) {
    const ctx = ctxOf(auth);
    const session = signing.openSigningSession(platform, ctx, agreementId, version);
    const upload = await signing.uploadSignature(platform, ctx, agreementId, version, { sessionId: session.sessionId, bytes: signaturePng(counter) });
    const basis = { signingSessionId: session.sessionId, artifactId: upload.artifactId, issuedPdfHash: session.pdfHash, consentTextVersion: session.consentTextVersion };
    const challenge = signing.signatureChallenge(platform, ctx, agreementId, version, basis);
    counter += 1;
    const assertion = devices.get(options.device ?? auth.actorId)!.assert(challenge.publicKey.challenge, { signCount: counter, ...(options.flags === undefined ? {} : { flags: options.flags }) } as never);
    const passkey = options.passkey === false ? {} : { passkey: { ...assertion, binding: options.binding ? options.binding(challenge.binding) : challenge.binding } };
    return { challenge, receipt: () => signing.signAgreement(platform, ctxOf(auth), agreementId, version, { ...basis, consent: true, ...passkey }, key()) };
  }

  it('cannot be issued until every signatory holds a passkey, and the seal is configured', async () => {
    const pkg = awardedPackage('AGV', voltline);
    const drafted = await draft([pkg], voltline, [voltSigner.signatoryId], { signatureLevel: 'ADVANCED' });
    assert.equal(revision(drafted.agreementId, 1).signatureLevel, 'ADVANCED');
    const codes = async () => (await agreements.issueFindings(platform, as('pm'), revision(drafted.agreementId, 1))).map((finding) => finding.code);
    assert.deepEqual((await codes()).filter((code) => code === 'SIGNATORY_NO_PASSKEY').length, 2, 'the host and the supplier signatory');
    enrol(hostSigner);
    enrol(voltSigner.auth);
    assert.deepEqual(await codes(), []);
    const configured = platform.seal;
    try {
      Object.assign(platform, { seal: new AgreementSeal('', '') });
      assert.ok((await codes()).includes('SEAL_UNCONFIGURED'));
    } finally {
      Object.assign(platform, { seal: configured });
    }
    await assert.rejects(() => draft([pkg], voltline, [voltSigner.signatoryId], { signatureLevel: 'NOTARISED' as never }), (error: { code?: string }) => error.code === 'FIELD_INVALID');
  });

  it('is signed only with the signatory’s own passkey, verified by PIN or biometric, over this exact signature', async () => {
    const pkg = awardedPackage('AGX', voltline);
    const drafted = await draft([pkg], voltline, [voltSigner.signatoryId], { signatureLevel: 'ADVANCED' });
    const id = drafted.agreementId;
    await submitAndIssue(id, 1);
    // No passkey answer at all.
    await refused(async () => (await signAdvanced(voltSigner.auth, id, 1, { passkey: false })).receipt(), 'PASSKEY_SIGNATURE_REQUIRED');
    // The authenticator did not verify the person.
    await refused(async () => (await signAdvanced(voltSigner.auth, id, 1, { flags: 0x01 })).receipt(), 'PASSKEY_USER_NOT_VERIFIED');
    // A statement naming another scan than the one being placed.
    await refused(async () => (await signAdvanced(voltSigner.auth, id, 1, { binding: (text) => text.replace(/"imageHash":"sha256:[0-9a-f]+"/, `"imageHash":"sha256:${'0'.repeat(64)}"`) })).receipt(), 'PASSKEY_BINDING_MISMATCH');
    // Somebody else's passkey.
    await refused(async () => (await signAdvanced(voltSigner.auth, id, 1, { device: hostSigner.actorId })).receipt(), 'PASSKEY_UNKNOWN');
    assert.equal(revision(id, 1).signatures.length, 0, 'nothing was recorded by any refusal');

    const supplier = await signAdvanced(voltSigner.auth, id, 1);
    const binding = JSON.parse(supplier.challenge.binding) as Record<string, unknown>;
    assert.equal(binding.issuedPdfHash, revision(id, 1).issued!.pdfHash);
    assert.equal(binding.slotId, 'SUPPLIER-1');
    assert.equal(binding.signsFor, 'Voltline Electrical Ltd');
    const receipt = supplier.receipt();
    assert.equal(receipt.status, 'PARTIALLY_SIGNED');
    const evidence = revision(id, 1).signatures[0]!;
    assert.equal(evidence.level, 'ADVANCED');
    assert.equal(evidence.passkey!.binding, supplier.challenge.binding);
    assert.equal(checkBoundEvidence(evidence.passkey!), true, 'the record checks again from itself');
    assert.equal(JSON.parse(evidence.passkey!.binding).imageHash, evidence.imageHash);

    await (await signAdvanced(hostSigner, id, 1)).receipt();
    assert.equal((await signing.finaliseAgreement(platform, { tenantId: seed.tenantId, projectId: project, id: `${id}-v1` })).executed, true);
    const executed = revision(id, 1);
    assert.equal(executed.status, 'EXECUTED');
    const pdf = await signing.agreementPdf(platform, ctxOf(voltSigner.auth), id, 1, 'executed');
    assert.equal(verifySeal(pdf.bytes).valid, true, 'the executed PDF is sealed');
    assert.equal((pdf.bytes.toString('latin1').match(/advanced, confirmed by passkey/g) ?? []).length, 2, 'each field says how it was signed');
    const view = signing.agreementView(platform, ctxOf(commercial), id, 1) as { signatureLevel: string; slots: Array<{ signed: { level: string } }>; final: { seal: { fingerprint256: string } } };
    assert.equal(view.signatureLevel, 'ADVANCED');
    assert.ok(view.slots.every((slot) => slot.signed.level === 'ADVANCED'));
    assert.equal(view.final.seal.fingerprint256, platform.seal.describe().fingerprint256);
  });

  it('is not asked of a simple agreement', async () => {
    const pkg = awardedPackage('AGY', voltline);
    const drafted = await draft([pkg], voltline, [voltSigner.signatoryId]);
    await submitAndIssue(drafted.agreementId, 1);
    await refused(() => signAdvanced(voltSigner.auth, drafted.agreementId, 1), 'PASSKEY_NOT_USED');
  });
});

describe('qualified electronic signatures, made with each signatory’s own trust service', () => {
  it('lets a Scottish simple contract be executed in the platform, once the deployment trusts a service', async () => {
    const pkg = awardedPackage('AGQ', voltline);
    const drafted = await draft([pkg], voltline, [voltSigner.signatoryId], { signatureLevel: 'QUALIFIED', jurisdiction: 'SCOTLAND', scotsLaw: { writingRequired: false, selfProvingRequired: true, registrationIntended: false } });
    const codes = async () => (await agreements.issueFindings(platform, as('pm'), revision(drafted.agreementId, 1))).map((finding) => finding.code);
    assert.deepEqual(await codes(), [], 'electronic under Scots law with qualified signatures');
    assert.equal(agreements.executionRoute('SCOTLAND', 'SIMPLE_CONTRACT', 'ADVANCED').route, 'ALTERNATIVE');
    assert.equal(agreements.executionRoute('ENGLAND_AND_WALES', 'DEED', 'QUALIFIED').route, 'ELECTRONIC', 'a deed under English law is executed in the platform with qualified signatures');
    const trusted = platform.qualifiedTrust;
    try {
      Object.assign(platform, { qualifiedTrust: new QualifiedTrust('', async () => Buffer.alloc(0)) });
      assert.ok((await codes()).includes('QUALIFIED_TRUST_UNCONFIGURED'));
    } finally {
      Object.assign(platform, { qualifiedTrust: trusted });
    }
  });

  it('accepts only each signatory’s own qualified signature over the exact issued PDF, then executes with the signatures in one container', async () => {
    const pkg = awardedPackage('AGU', voltline);
    const drafted = await draft([pkg], voltline, [voltSigner.signatoryId], { signatureLevel: 'QUALIFIED', jurisdiction: 'SCOTLAND', scotsLaw: { writingRequired: false, selfProvingRequired: true, registrationIntended: false } });
    const id = drafted.agreementId;
    await submitAndIssue(id, 1);
    const issued = (await signing.agreementPdf(platform, ctxOf(voltSigner.auth), id, 1, 'issued')).bytes;
    const kim = qtsp.issue('Kim Lowe');
    const owner = qtsp.issue(platform.user(hostSigner.actorId).name);
    let lastSession = '';
    const upload = async (auth: AuthContext, cms: Buffer, signKey = key(), sessionId?: string) => {
      lastSession = sessionId ?? signing.openSigningSession(platform, ctxOf(auth), id, 1).sessionId;
      return signing.signQualified(platform, ctxOf(auth), id, 1, { signingSessionId: lastSession, bytes: cms }, signKey);
    };
    // A scan and a tick do not sign a qualified agreement.
    await refused(() => signAs(voltSigner.auth, id, 1, 51), 'QUALIFIED_SIGNATURE_REQUIRED');
    // A revoked certificate (on the list before it is first read), somebody else's, and a signature over another file.
    const revokedKim = qtsp.issue('Kim Lowe');
    revokedSerials.push(revokedKim.serial);
    await refused(() => upload(voltSigner.auth, qtsp.sign(issued, revokedKim)), 'QUALIFIED_CERTIFICATE_REVOKED');
    await refused(() => upload(voltSigner.auth, qtsp.sign(issued, qtsp.issue('Someone Else'))), 'QUALIFIED_NAME_MISMATCH');
    await refused(() => upload(voltSigner.auth, qtsp.sign(Buffer.concat([issued, Buffer.from(' ')]), kim)), 'QUALIFIED_SIGNATURE_WRONG_DOCUMENT');
    // Not this person's field: another supplier's signatory is not told it exists.
    await assert.rejects(() => upload(civilsSigner.auth, qtsp.sign(issued, kim)), (error: { status?: number }) => error.status === 404);
    assert.equal(revision(id, 1).signatures.length, 0, 'no refusal recorded anything');

    const supplierKey = key();
    const supplierSignature = qtsp.sign(issued, kim);
    const first = await upload(voltSigner.auth, supplierSignature, supplierKey);
    const supplierSession = lastSession;
    assert.equal(first.status, 'PARTIALLY_SIGNED');
    const evidence = revision(id, 1).signatures[0]!;
    assert.equal(evidence.level, 'QUALIFIED');
    assert.equal(evidence.qualified!.signer.name, 'Kim Lowe');
    assert.equal(evidence.qualified!.anchor.fingerprint256, platform.qualifiedTrust.anchors()[0]!.fingerprint256);
    assert.equal(evidence.qualified!.revocation[0]!.url, 'http://crl.qtsp.example/ca.crl');
    assert.equal(evidence.imageHash, undefined, 'no scan: the signature is the file');
    assert.ok(platform.ledger.list(project, 'EvidenceItem').some((item) => item.state.type === 'AGREEMENT_QUALIFIED_SIGNATURE' && item.state.hash === evidence.qualified!.cmsHash));
    assert.equal((await upload(voltSigner.auth, supplierSignature, supplierKey, supplierSession)).replayed, true, 'a replay returns the same receipt');

    const last = await upload(hostSigner, qtsp.sign(issued, owner));
    assert.equal(last.status, 'FINALISING');
    assert.equal((await signing.finaliseAgreement(platform, { tenantId: seed.tenantId, projectId: project, id: `${id}-v1` })).executed, true);
    const executed = revision(id, 1);
    assert.equal(executed.status, 'EXECUTED');
    const pdf = (await signing.agreementPdf(platform, ctxOf(voltSigner.auth), id, 1, 'executed')).bytes;
    assert.equal((pdf.toString('latin1').match(/Qualified electronic signature/g) ?? []).length, 2, 'each field says how it was signed');
    assert.equal(verifySeal(pdf).valid, true);

    // The container: mimetype first and stored, the issued PDF byte for byte, one signature file with both signers.
    const asics = await signing.agreementPdf(platform, ctxOf(voltSigner.auth), id, 1, 'container');
    assert.equal(asics.contentType, 'application/vnd.etsi.asic-s+zip');
    const entries = zipEntries(asics.bytes);
    assert.deepEqual(entries.map((entry) => entry.name), ['mimetype', `${executed.reference}-rev1.pdf`, 'META-INF/signature.p7s']);
    assert.equal(entries[0]!.method, 0);
    assert.equal(zipEntryBytes(asics.bytes, entries[0]!, 1024).toString(), 'application/vnd.etsi.asic-s+zip');
    assert.ok(zipEntryBytes(asics.bytes, entries[1]!, 10_000_000).equals(issued));
    const p7s = zipEntryBytes(asics.bytes, entries[2]!, 1_000_000);
    assert.equal(p7s.includes(kim.der) && p7s.includes(owner.der), true, 'both certificates');
    const container = platform.ledger.get({ refType: 'ContractContainer', refId: executed.filed!.containerId })!.state as unknown as agreements.ContractContainer;
    assert.ok(container.contents.some((entry) => entry.role === 'SIGNATURES' && entry.hash === executed.final!.container!.hash));
    if (spawnSync('openssl', ['version']).status === 0) {
      const dir = mkdtempSync(join(tmpdir(), 'construx-asics-'));
      writeFileSync(join(dir, 'signature.p7s'), p7s);
      writeFileSync(join(dir, 'issued.pdf'), issued);
      const check = spawnSync('openssl', ['cms', '-verify', '-binary', '-inform', 'DER', '-in', join(dir, 'signature.p7s'), '-content', join(dir, 'issued.pdf'), '-noverify', '-out', join(dir, 'out.bin')]);
      assert.equal(check.status, 0, `openssl verifies every signature in the container: ${check.stderr.toString()}`);
    }
    // The copies sent carry the container as well as the PDF.
    await signing.dispatchDeliveries(platform, { tenantId: seed.tenantId, projectId: project, id: `${id}-v1` });
    const mail = received.filter((entry) => entry.data.includes(executed.final!.container!.filename));
    assert.equal(mail.length, 2, 'both organisations are sent the container');
  });

  it('accepts the PDF signed inside by each signatory in turn, and executes with that PDF as the signed instrument', async () => {
    const pkg = awardedPackage('AGO', voltline);
    const drafted = await draft([pkg], voltline, [voltSigner.signatoryId], { signatureLevel: 'QUALIFIED', jurisdiction: 'SCOTLAND', scotsLaw: { writingRequired: false, selfProvingRequired: true, registrationIntended: false } });
    const id = drafted.agreementId;
    await submitAndIssue(id, 1);
    const issued = (await signing.agreementPdf(platform, ctxOf(voltSigner.auth), id, 1, 'issued')).bytes;
    const issuedRevision = revision(id, 1);
    const boxOf = (party: 'HOST' | 'SUPPLIER') => issuedRevision.issued!.fields.find((field) => field.slotId === issuedRevision.slots.find((slot) => slot.party === party)!.slotId)!;
    const [supplierBox, hostBox] = [boxOf('SUPPLIER'), boxOf('HOST')];
    const inside = (box: { x: number; y: number }) => `[${box.x + 4} ${box.y + 4} ${box.x + 200} ${box.y + 60}]`;
    const kim = qtsp.issue('Kim Lowe');
    const owner = qtsp.issue(platform.user(hostSigner.actorId).name);
    const upload = async (auth: AuthContext, bytes: Buffer) => {
      const session = signing.openSigningSession(platform, ctxOf(auth), id, 1).sessionId;
      return signing.signQualified(platform, ctxOf(auth), id, 1, { signingSessionId: session, bytes }, key());
    };
    // Drawn in the other party's field, or with the agreement's words changed: refused, nothing recorded.
    await refused(() => upload(voltSigner.auth, padesSign(issued, (content) => qtsp.sign(content, kim), { pageIndex: hostBox.page, rect: inside(hostBox) })), 'QUALIFIED_PDF_REFUSED');
    const contentObject = Number(/\/Contents (\d+) 0 R/.exec(padesBody(issued, Number(/\/Kids \[(\d+) 0 R/.exec(issued.toString('latin1'))![1])))![1]);
    await refused(() => upload(voltSigner.auth, padesSign(issued, (content) => qtsp.sign(content, kim), { pageIndex: supplierBox.page, rect: inside(supplierBox), extra: [[contentObject, '<< /Length 20 >>\nstream\nBT (Sum: 1) Tj ET\n\nendstream']] })), 'QUALIFIED_PDF_REFUSED');
    assert.equal(revision(id, 1).signatures.length, 0);

    const first = padesSign(issued, (content) => qtsp.sign(content, kim), { pageIndex: supplierBox.page, rect: inside(supplierBox), fieldName: 'Kim Lowe' });
    assert.equal((await upload(voltSigner.auth, first)).status, 'PARTIALLY_SIGNED');
    const afterFirst = revision(id, 1);
    assert.equal(afterFirst.signedPdf!.signatures, 1);
    assert.equal(afterFirst.signatures[0]!.qualified!.embedded!.fieldName, 'Kim Lowe');
    assert.deepEqual(afterFirst.signatures[0]!.qualified!.embedded!.appearance, { page: supplierBox.page, rect: [supplierBox.x + 4, supplierBox.y + 4, supplierBox.x + 200, supplierBox.y + 60] });
    assert.ok((await signing.agreementPdf(platform, ctxOf(hostSigner), id, 1, 'signed')).bytes.equals(first), 'the next signatory downloads the PDF as it now stands');
    // A detached signature now, or the issued PDF signed as if nobody had: refused, saying why.
    await refused(() => upload(hostSigner, qtsp.sign(issued, owner)), 'QUALIFIED_MODE_MISMATCH');
    await refused(() => upload(hostSigner, padesSign(issued, (content) => qtsp.sign(content, owner), { pageIndex: hostBox.page, rect: inside(hostBox) })), 'AGREEMENT_SIGNED_PDF_STALE');

    const second = padesSign(first, (content) => qtsp.sign(content, owner), { pageIndex: hostBox.page, rect: inside(hostBox) });
    assert.equal((await upload(hostSigner, second)).status, 'FINALISING');
    const { reports } = await signing.signatureValidation(platform, ctxOf(voltSigner.auth), id, 1);
    assert.deepEqual(reports.map((entry) => entry.report.valid), [true, true], JSON.stringify(reports.map((entry) => entry.report.checks)));

    assert.equal((await signing.finaliseAgreement(platform, { tenantId: seed.tenantId, projectId: project, id: `${id}-v1` })).executed, true);
    const executed = revision(id, 1);
    assert.equal(executed.final!.container!.contentType, 'application/pdf');
    const instrument = await signing.agreementPdf(platform, ctxOf(voltSigner.auth), id, 1, 'container');
    assert.equal(instrument.contentType, 'application/pdf');
    assert.ok(instrument.bytes.equals(second), 'the signed instrument is the PDF both signed');
    assert.match(instrument.filename, /-signed\.pdf$/);
    if (spawnSync('pdfsig', ['-v']).status === 0) {
      const dir = mkdtempSync(join(tmpdir(), 'construx-pades-'));
      writeFileSync(join(dir, 'signed.pdf'), instrument.bytes);
      const check = spawnSync('pdfsig', ['-nocert', join(dir, 'signed.pdf')]).stdout.toString();
      assert.equal((check.match(/Signature is Valid/g) ?? []).length, 2, `poppler reads both signatures as valid: ${check}`);
    }
    await signing.dispatchDeliveries(platform, { tenantId: seed.tenantId, projectId: project, id: `${id}-v1` });
    assert.equal(received.filter((entry) => entry.data.includes(executed.final!.container!.filename)).length, 2, 'both organisations are sent the signed PDF');
  });

  it('is time-stamped as it arrives, keeps the OCSP answers it relied on, and is validated again later from those alone', async () => {
    const second = qualifiedTrustService({ ocspUrl: 'http://ocsp.second-qtsp.example/', commonName: 'Second Qualified CA' });
    let online = true;
    const asked: string[] = [];
    const transport = {
      get: async (url: string) => {
        throw new Error(`no list at ${url}`);
      },
      post: async (url: string, payload: Buffer) => {
        asked.push(url);
        if (!online) throw new Error('connection refused');
        if (url === 'http://ocsp.second-qtsp.example/') return second.ocsp(payload);
        if (url === 'http://tsa.second-qtsp.example/') return second.timestampResponse(payload);
        throw new Error(`nothing at ${url}`);
      },
    };
    const trusted = platform.qualifiedTrust;
    Object.assign(platform, { qualifiedTrust: new QualifiedTrust(second.anchorPem, transport, { tsaUrl: 'http://tsa.second-qtsp.example/', tsaAnchorsPem: second.anchorPem }) });
    try {
      const pkg = awardedPackage('AGJ', voltline);
      const drafted = await draft([pkg], voltline, [voltSigner.signatoryId], { signatureLevel: 'QUALIFIED', jurisdiction: 'SCOTLAND', scotsLaw: { writingRequired: false, selfProvingRequired: true, registrationIntended: false } });
      const id = drafted.agreementId;
      await submitAndIssue(id, 1);
      const issued = (await signing.agreementPdf(platform, ctxOf(voltSigner.auth), id, 1, 'issued')).bytes;
      const sign = async (auth: AuthContext, name: string) => {
        const session = signing.openSigningSession(platform, ctxOf(auth), id, 1).sessionId;
        return signing.signQualified(platform, ctxOf(auth), id, 1, { signingSessionId: session, bytes: second.sign(issued, second.issue(name)) }, key());
      };
      await sign(voltSigner.auth, 'Kim Lowe');
      const evidence = revision(id, 1).signatures[0]!.qualified!;
      assert.equal(evidence.revocation[0]!.kind, 'OCSP');
      assert.equal(evidence.revocation[0]!.status, 'GOOD');
      assert.ok(evidence.stampedOnReceipt, 'time-stamped as it arrived');
      assert.match(evidence.stampedOnReceipt!.tsa, /Test Qualified TSA/);
      assert.equal(evidence.kept!.chainHashes.length, 1);
      assert.equal(evidence.kept!.revocation[0]!.kind, 'OCSP');
      const stored = (await platform.evidence.fetch(seed.tenantId, evidence.cmsHash)).bytes;
      assert.equal(signatureTimestamps(parseDetached(stored)).length, 1, 'the stored signature carries its time-stamp');
      await sign(hostSigner, platform.user(hostSigner.actorId).name);
      assert.deepEqual([...new Set(asked)].sort(), ['http://ocsp.second-qtsp.example/', 'http://tsa.second-qtsp.example/']);

      // Every service stops answering; the record still validates, as at each signature's time-stamp.
      online = false;
      const { reports } = await signing.signatureValidation(platform, ctxOf(voltSigner.auth), id, 1);
      assert.equal(reports.length, 2);
      for (const entry of reports) {
        assert.equal(entry.report.valid, true, JSON.stringify(entry.report.checks));
        assert.equal(entry.report.proofOfTime, 'SIGNATURE_TIMESTAMP');
        assert.ok(entry.report.checks.some((check) => /OCSP good/.test(check.detail)));
      }
      assert.equal((await signing.signatureValidation(platform, ctxOf(hostSigner), id, 1)).reports.length, 2, 'the host’s signatory reads it too');
      await assert.rejects(() => signing.signatureValidation(platform, ctxOf(civilsSigner.auth), id, 1), (error: { status?: number }) => error.status === 404);

      // Executed: the container carries every OCSP answer relied on, in the CMS revocation field.
      online = true;
      assert.equal((await signing.finaliseAgreement(platform, { tenantId: seed.tenantId, projectId: project, id: `${id}-v1` })).executed, true);
      // The seal on the executed PDF is time-stamped by the same authority (PAdES B-T), and said not to be qualified: its key is a file.
      const executedSeal = revision(id, 1).final!.seal!;
      assert.ok(executedSeal.timestampedAt);
      assert.equal(executedSeal.qualified, false);
      assert.equal(executedSeal.device, 'FILE');
      assert.equal(verifySeal((await signing.agreementPdf(platform, ctxOf(voltSigner.auth), id, 1, 'executed')).bytes).timestamped, true);
      const asics = await signing.agreementPdf(platform, ctxOf(voltSigner.auth), id, 1, 'container');
      const p7s = zipEntryBytes(asics.bytes, zipEntries(asics.bytes)[2]!, 1_000_000);
      for (const entry of revision(id, 1).signatures) {
        const answer = (await platform.evidence.fetch(seed.tenantId, entry.qualified!.kept!.revocation[0]!.hash)).bytes;
        assert.ok(p7s.includes(answer), `${entry.name}’s OCSP answer is in the container`);
      }
      if (spawnSync('openssl', ['version']).status === 0) {
        const dir = mkdtempSync(join(tmpdir(), 'construx-asics-lt-'));
        writeFileSync(join(dir, 'signature.p7s'), p7s);
        writeFileSync(join(dir, 'issued.pdf'), issued);
        const check = spawnSync('openssl', ['cms', '-verify', '-binary', '-inform', 'DER', '-in', join(dir, 'signature.p7s'), '-content', join(dir, 'issued.pdf'), '-noverify', '-out', join(dir, 'out.bin')]);
        assert.equal(check.status, 0, `openssl reads the container's signatures with their OCSP answers: ${check.stderr.toString()}`);
      }
    } finally {
      Object.assign(platform, { qualifiedTrust: trusted });
    }
  });
});

describe('a deed executed in the platform (Companies Act 2006 s44)', () => {
  it('takes the route the law of its jurisdiction allows, and an execution s44 recognises', () => {
    const route = (jurisdiction: agreements.Jurisdiction, level: agreements.SignatureLevel) => agreements.executionRoute(jurisdiction, 'DEED', level).route;
    assert.equal(route('ENGLAND_AND_WALES', 'SIMPLE'), 'ALTERNATIVE', 'a consent tick does not execute a deed here');
    assert.equal(route('ENGLAND_AND_WALES', 'ADVANCED'), 'ELECTRONIC');
    assert.equal(route('ENGLAND_AND_WALES', 'QUALIFIED'), 'ELECTRONIC');
    assert.equal(route('NORTHERN_IRELAND', 'QUALIFIED'), 'ALTERNATIVE');
    assert.equal(route('SCOTLAND', 'QUALIFIED'), 'ALTERNATIVE');
    const parties = { host: { legalName: 'Meridian' }, supplier: { legalName: 'Voltline' } } as agreements.SubcontractAgreement['parties'];
    const codes = (people: Array<{ party: 'HOST' | 'SUPPLIER'; name: string; capacity: string }>) => agreements.deedFindings({ reference: 'SA-X', parties }, people).map((finding) => finding.subject);
    assert.deepEqual(codes([{ party: 'HOST', name: 'A', capacity: 'Managing Director' }, { party: 'SUPPLIER', name: 'B', capacity: 'Director' }]), [], 'a director each, witnessed');
    assert.deepEqual(codes([{ party: 'HOST', name: 'A', capacity: 'Director' }, { party: 'HOST', name: 'C', capacity: 'Company Secretary' }, { party: 'SUPPLIER', name: 'B', capacity: 'Director' }]), [], 'two authorised signatories');
    assert.deepEqual(codes([{ party: 'HOST', name: 'A', capacity: 'Contracts Manager' }, { party: 'SUPPLIER', name: 'B', capacity: 'Director' }]), ['Meridian'], 'alone, not a director');
    assert.deepEqual(codes([{ party: 'HOST', name: 'A', capacity: 'Director' }, { party: 'HOST', name: 'C', capacity: 'Estimator' }, { party: 'SUPPLIER', name: 'B', capacity: 'Director' }]), ['Meridian'], 'two, one not an officer');
    assert.deepEqual(codes([{ party: 'HOST', name: 'A', capacity: 'Director' }, { party: 'HOST', name: 'a', capacity: 'Director' }, { party: 'SUPPLIER', name: 'B', capacity: 'Director' }]), ['Meridian'], 'the same person twice');
    assert.deepEqual(codes([{ party: 'HOST', name: 'A', capacity: 'Director' }, { party: 'SUPPLIER', name: 'B', capacity: 'Director' }, { party: 'SUPPLIER', name: 'C', capacity: 'Director' }, { party: 'SUPPLIER', name: 'D', capacity: 'Director' }]), ['Voltline'], 'three');
  });

  it('is executed by two authorised signatories for one company and a director with an attesting witness for the other, and delivered on execution', async () => {
    setIssuerProfile(platform, seed.users.admin!.auth, {
      signatories: [
        { userId: seed.users.owner!.id, title: 'Managing Director', documents: ['contract'] },
        { userId: approver.actorId, title: 'Company Secretary', documents: ['contract'] },
      ],
    });
    const pkg = awardedPackage('AGI', voltline);
    const drafted = await draft([pkg], voltline, [voltSigner.signatoryId], { executionProfile: 'DEED', signatureLevel: 'QUALIFIED', hostSecondSignatoryUserId: approver.actorId, hostSecondCapacity: 'Company Secretary' });
    const id = drafted.agreementId;
    assert.deepEqual((await agreements.issueFindings(platform, as('pm'), revision(id, 1))).map((finding) => finding.code), []);
    await submitAndIssue(id, 1);
    const issuedRevision = revision(id, 1);
    assert.deepEqual(issuedRevision.slots.map((slot) => [slot.slotId, Boolean(slot.witnessed)]), [['HOST-1', false], ['HOST-2', false], ['SUPPLIER-1', true]]);
    const issued = (await signing.agreementPdf(platform, ctxOf(voltSigner.auth), id, 1, 'issued')).bytes;
    assert.ok(issued.toString('latin1').includes('THIS AGREEMENT IS EXECUTED AS A DEED'), 'the deed says so on its face');
    assert.ok(issued.toString('latin1').includes('Executed as a deed by Voltline Electrical Ltd acting by'));
    const sign = async (auth: AuthContext, name: string) => {
      const sessionId = signing.openSigningSession(platform, ctxOf(auth), id, 1).sessionId;
      const result = await signing.signQualified(platform, ctxOf(auth), id, 1, { signingSessionId: sessionId, bytes: qtsp.sign(issued, qtsp.issue(name)) }, key());
      return { sessionId, result };
    };
    assert.equal((await sign(hostSigner, platform.user(hostSigner.actorId).name)).result.status, 'PARTIALLY_SIGNED');
    assert.equal((await sign(approver, 'Ada Brooks')).result.status, 'PARTIALLY_SIGNED');
    const kim = await sign(voltSigner.auth, 'Kim Lowe');
    assert.equal(kim.result.status, 'PARTIALLY_SIGNED', 'every field is signed, and the witness has not attested');
    assert.equal((await signing.finaliseAgreement(platform, { tenantId: seed.tenantId, projectId: project, id: `${id}-v1` })).executed, false);

    const witness = { signingSessionId: kim.sessionId, name: 'Sam Patel', address: '4 Mill Lane, Stafford ST16 2AB', occupation: 'Site engineer', declaration: true };
    assert.throws(() => signing.attestWitness(platform, ctxOf(voltSigner.auth), id, 1, { ...witness, declaration: false }, key()), (error: { code?: string }) => error.code === 'WITNESS_DECLARATION_REQUIRED');
    assert.throws(() => signing.attestWitness(platform, ctxOf(voltSigner.auth), id, 1, { ...witness, name: 'kim lowe' }, key()), (error: { code?: string }) => error.code === 'WITNESS_IS_A_SIGNATORY');
    assert.throws(() => signing.attestWitness(platform, ctxOf(hostSigner), id, 1, witness, key()), (error: { code?: string }) => error.code === 'WITNESS_NOT_NEEDED', 'the host signed by two, with no witness');
    // Only in the session the signature was made in (once signed, no other session opens for it).
    assert.throws(() => signing.openSigningSession(platform, ctxOf(voltSigner.auth), id, 1));
    assert.throws(() => signing.attestWitness(platform, ctxOf(voltSigner.auth), id, 1, { ...witness, signingSessionId: 'AGS-NOT-THIS' }, key()), (error: { code?: string }) => error.code === 'SIGNING_SESSION_INVALID');
    const attestKey = key();
    const attested = signing.attestWitness(platform, ctxOf(voltSigner.auth), id, 1, witness, attestKey);
    assert.equal(attested.status, 'FINALISING');
    assert.equal(signing.attestWitness(platform, ctxOf(voltSigner.auth), id, 1, witness, attestKey).replayed, true);
    assert.throws(() => signing.attestWitness(platform, ctxOf(voltSigner.auth), id, 1, witness, key()), (error: { code?: string }) => error.code === 'WITNESS_ALREADY_RECORDED' || error.code === 'AGREEMENT_REVISION_STALE');
    const recorded = revision(id, 1).signatures.find((entry) => entry.slotId === 'SUPPLIER-1')!.witness!;
    assert.equal(recorded.name, 'Sam Patel');
    assert.match(recorded.declaration, /was physically present with Kim Lowe when they signed this deed for Voltline Electrical Ltd/);

    assert.equal((await signing.finaliseAgreement(platform, { tenantId: seed.tenantId, projectId: project, id: `${id}-v1` })).executed, true);
    const executed = revision(id, 1);
    assert.ok(executed.final!.deed, 'delivered on execution');
    assert.equal(executed.final!.deed!.deliveredAt, executed.final!.executedAt);
    const pdf = (await signing.agreementPdf(platform, ctxOf(voltSigner.auth), id, 1, 'executed')).bytes.toString('latin1');
    assert.ok(pdf.includes('Attested by Sam Patel'));
    assert.ok(pdf.includes('Presence declared by the witness'));
    assert.equal((pdf.match(/Qualified electronic signature/g) ?? []).length, 3);
  });

  it('refuses a second host signatory on a simple contract, and on a deed one not on the organisation profile', async () => {
    const simple = await draft([awardedPackage('AHB', voltline)], voltline, [voltSigner.signatoryId], { hostSecondSignatoryUserId: approver.actorId, hostSecondCapacity: 'Company Secretary' });
    assert.ok((await agreements.issueFindings(platform, as('pm'), revision(simple.agreementId, 1))).some((finding) => finding.code === 'SECOND_SIGNATORY_NOT_NEEDED'));
    await refused(() => draft([awardedPackage('AHC', voltline)], voltline, [voltSigner.signatoryId], { hostSecondSignatoryUserId: seed.users.owner!.id, hostSecondCapacity: 'Director' }), 'FIELD_INVALID');
    const deed = await draft([awardedPackage('AHD', voltline)], voltline, [voltSigner.signatoryId], { executionProfile: 'DEED', signatureLevel: 'QUALIFIED', hostSecondSignatoryUserId: commercial.actorId, hostSecondCapacity: 'Director' });
    assert.ok((await agreements.issueFindings(platform, as('pm'), revision(deed.agreementId, 1))).some((finding) => finding.code === 'SIGNATORY_NOT_AUTHORISED' && finding.subject === commercial.actorId));
  });
});

describe('Scots law: the statutory test applied to the facts recorded', () => {
  it('sets the least signature from the facts, with the provision it rests on', () => {
    const facts = (writingRequired: boolean, selfProvingRequired: boolean, registrationIntended: boolean) => ({ writingRequired, selfProvingRequired, registrationIntended, recordedBy: 'u', recordedAt: iso(0) });
    assert.equal(agreements.scotsRequirement(undefined).level, 'QUALIFIED', 'nothing recorded: the strictest');
    assert.match(agreements.scotsRequirement(undefined).because, /not recorded/);
    assert.equal(agreements.scotsRequirement(facts(false, false, false)).level, 'SIMPLE');
    assert.match(agreements.scotsRequirement(facts(false, false, false)).because, /s1\(1\)/);
    assert.equal(agreements.scotsRequirement(facts(true, false, false)).level, 'ADVANCED');
    assert.match(agreements.scotsRequirement(facts(true, false, false)).because, /s9B.*reg 2/);
    assert.equal(agreements.scotsRequirement(facts(false, true, false)).level, 'QUALIFIED');
    assert.match(agreements.scotsRequirement(facts(false, true, false)).because, /s9C.*reg 3/);
    assert.equal(agreements.scotsRequirement(facts(false, false, true)).level, 'QUALIFIED');
    assert.match(agreements.scotsRequirement(facts(false, false, true)).because, /Books of Council and Session/);
    const route = (level: agreements.SignatureLevel, recorded?: ReturnType<typeof facts>) => agreements.executionRoute('SCOTLAND', 'SIMPLE_CONTRACT', level, recorded);
    assert.equal(route('SIMPLE', facts(false, false, false)).route, 'ELECTRONIC');
    assert.equal(route('SIMPLE', facts(true, false, false)).route, 'ALTERNATIVE');
    assert.equal(route('ADVANCED', facts(true, false, false)).route, 'ELECTRONIC');
    assert.equal(route('ADVANCED', facts(false, true, false)).route, 'ALTERNATIVE');
    assert.equal(route('QUALIFIED', facts(false, false, true)).route, 'ELECTRONIC');
    assert.equal(route('ADVANCED').route, 'ALTERNATIVE');
  });

  it('records the answers as the drafter’s and applies them at issue, and refuses a Scottish draft that does not give all three', async () => {
    const drafted = await draft([awardedPackage('AHE', voltline)], voltline, [voltSigner.signatoryId], { jurisdiction: 'SCOTLAND', scotsLaw: { writingRequired: false, selfProvingRequired: false, registrationIntended: false } });
    const id = drafted.agreementId;
    const first = revision(id, 1);
    assert.equal(first.scotsLaw!.recordedBy, as('pm').auth.actorId);
    assert.deepEqual((await agreements.issueFindings(platform, as('pm'), first)).map((finding) => finding.code), [], 'an ordinary Scottish subcontract, signed simply');
    const view = signing.agreementView(platform, ctxOf(commercial), id, 1) as { scotsRequirement: { level: string } };
    assert.equal(view.scotsRequirement.level, 'SIMPLE');

    // No answers, some missing, or one that is not yes or no: refused, naming each question unanswered.
    const answersRefused = async (scotsLaw: unknown, fields: string[]) => {
      await assert.rejects(
        () => draft([awardedPackage(`AH${'GIJKLM'[fields.length]}`, voltline)], voltline, [voltSigner.signatoryId], { jurisdiction: 'SCOTLAND', ...(scotsLaw === undefined ? {} : { scotsLaw: scotsLaw as never }) }),
        (error: { code?: string; fieldErrors?: Array<{ field: string }> }) => error.code === 'SCOTS_LAW_ANSWERS_REQUIRED' && JSON.stringify(error.fieldErrors?.map((entry) => entry.field)) === JSON.stringify(fields.map((field) => `scotsLaw.${field}`)),
      );
    };
    await answersRefused(undefined, ['writingRequired', 'selfProvingRequired', 'registrationIntended']);
    await answersRefused({ writingRequired: false }, ['selfProvingRequired', 'registrationIntended']);
    await answersRefused({ writingRequired: 'no', selfProvingRequired: false, registrationIntended: false }, ['writingRequired']);
    // Amended without the answers: refused, and the answers stand.
    const { scotsLaw: _facts, ...rest } = first;
    void _facts;
    await refused(() => Promise.resolve().then(() => agreements.amendAgreement(platform, as('pm', v('SubcontractAgreement', `${id}-v1`)), id, 1, { ...rest, packageIds: first.packageIds, annexes: first.annexes.map(({ title, kind, evidenceHash, precedence }) => ({ title, kind, evidenceHash, precedence })), sections: first.sections } as unknown as agreements.AgreementDraftInput, key())), 'SCOTS_LAW_ANSWERS_REQUIRED');
    assert.ok(revision(id, 1).scotsLaw);
    // A Scottish draft recorded before the answers were required is not issued until they are given.
    const older = { ...first, scotsLaw: undefined };
    assert.deepEqual((await agreements.issueFindings(platform, as('pm'), older)).map((finding) => finding.code), ['SCOTS_LAW_ANSWERS_MISSING']);
    // A Scottish deed is executed outside the platform whatever the answers, so none is asked for.
    const deed = await draft([awardedPackage('AHN', voltline)], voltline, [voltSigner.signatoryId], { jurisdiction: 'SCOTLAND', executionProfile: 'DEED' });
    assert.equal(revision(deed.agreementId, 1).scotsLaw, undefined);
  });
});

describe('the scanned signature itself', () => {
  it('quarantines an upload while the scanner is down, refuses to sign with it, and releases it once scanned', async () => {
    const pkg = awardedPackage('AGG', voltline);
    const drafted = await draft([pkg], voltline, [voltSigner.signatoryId]);
    await submitAndIssue(drafted.agreementId, 1);
    const ctx = ctxOf(voltSigner.auth);
    const session = signing.openSigningSession(platform, ctx, drafted.agreementId, 1);
    // A scanner configured at a port nobody answers on.
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const port = (closed.address() as { port: number }).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    const saved = { host: config.antivirus.host, port: config.antivirus.port };
    Object.assign(config.antivirus, { host: '127.0.0.1', port });
    let artifactId = '';
    try {
      const upload = await signing.uploadSignature(platform, ctx, drafted.agreementId, 1, { sessionId: session.sessionId, bytes: signaturePng(14) });
      assert.equal(upload.scanState, 'PENDING_SCAN');
      assert.equal(upload.preview, undefined);
      artifactId = upload.artifactId;
      await refused(() => signing.signAgreement(platform, ctxOf(voltSigner.auth), drafted.agreementId, 1, { signingSessionId: session.sessionId, artifactId, issuedPdfHash: session.pdfHash, consentTextVersion: session.consentTextVersion, consent: true }, key()), 'SCAN_NOT_READY');
    } finally {
      Object.assign(config.antivirus, saved);
    }
    // The scanner is "back" (here: none configured, so it is rebuilt and recorded as not scanned).
    const status = await signing.artifactStatus(platform, ctx, drafted.agreementId, 1, artifactId);
    assert.equal(status.scanState, 'NOT_SCANNED');
    assert.match(status.preview!, /^data:image\/png/);
    const receipt = signing.signAgreement(platform, ctxOf(voltSigner.auth), drafted.agreementId, 1, { signingSessionId: session.sessionId, artifactId, issuedPdfHash: session.pdfHash, consentTextVersion: session.consentTextVersion, consent: true }, key());
    assert.equal(receipt.status, 'PARTIALLY_SIGNED');
  });

  it('keeps the image out of the evidence namespace, and refuses something that is not a signature', async () => {
    const record = revision(AGR, 1);
    const imageHash = record.signatures[0]!.imageHash!;
    assert.equal(await platform.evidence.holds(seed.tenantId, imageHash), false, 'not in the tenancy’s evidence store');
    assert.equal(await platform.evidence.holds(signing.signatureNamespace(seed.tenantId), imageHash), true);
    assert.equal(platform.ledger.list(project, 'EvidenceItem').some((item) => item.state.hash === imageHash), false, 'no evidence record names it');

    const pkg = awardedPackage('AGH', voltline);
    const drafted = await draft([pkg], voltline, [voltSigner.signatoryId]);
    await submitAndIssue(drafted.agreementId, 1);
    const session = signing.openSigningSession(platform, ctxOf(voltSigner.auth), drafted.agreementId, 1);
    await refused(() => signing.uploadSignature(platform, ctxOf(voltSigner.auth), drafted.agreementId, 1, { sessionId: session.sessionId, bytes: encodeGreyPng(200, 100, new Uint8Array(20_000).fill(240)) }), 'SIGNATURE_BLANK');
    await refused(() => signing.uploadSignature(platform, ctxOf(voltSigner.auth), drafted.agreementId, 1, { sessionId: session.sessionId, bytes: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]) }), 'SIGNATURE_FORMAT');
  });
});

describe('signing tasks and the recipient at dispatch', () => {
  it('tells each signatory there is an agreement to sign when it is issued', async () => {
    const pkg = awardedPackage('AGN', voltline);
    const drafted = await draft([pkg], voltline, [voltSigner.signatoryId]);
    await submitAndIssue(drafted.agreementId, 1);
    const told = entriesByCodePrefix(platform, 'contract.pending_signature', Number.MAX_SAFE_INTEGER).filter((entry) => entry.payload.agreementId === drafted.agreementId);
    assert.equal(told.length, 1);
    assert.deepEqual(told[0]!.recipients.map((recipient) => recipient.id).sort(), [seed.users.owner!.id, voltSigner.userId].sort());
    assert.match(String(told[0]!.payload.item), /revision 1 — Substation C/);
  });

  it('holds a copy whose main address changed and is not verified, then sends it to the newly verified address', async () => {
    const pkg = awardedPackage('AGR', voltline);
    const drafted = await draft([pkg], voltline, [voltSigner.signatoryId]);
    await submitAndIssue(drafted.agreementId, 1);
    await signAs(voltSigner.auth, drafted.agreementId, 1, 31);
    await signAs(hostSigner, drafted.agreementId, 1, 32);
    // The supplier changes its main address while the agreement is being signed, and has not confirmed it.
    const gov = platform.context(seed.users.pm!.auth, `${seed.tenantId}-governance`, { source: 'WEB' });
    supplychain.updateSupplierContact(gov, voltline, { contactEmail: 'legal@voltline.example' });
    const before = received.length;
    await signing.sweepAgreements(platform, { projectId: project });
    const held = revision(drafted.agreementId, 1);
    assert.equal(held.status, 'EXECUTED');
    const supplierCopy = held.deliveries.find((delivery) => delivery.party === 'SUPPLIER')!;
    assert.equal(supplierCopy.status, 'FAILED');
    assert.match(supplierCopy.attempts.at(-1)!.response, /^Not sent: recipient review needed/);
    assert.equal(held.deliveries.find((delivery) => delivery.party === 'HOST')!.status, 'SENT');
    const sentNow = received.slice(before);
    const thisPdf = sentNow.filter((mail) => attachmentOf(mail.data) && hashBytes(attachmentOf(mail.data)!) === held.final!.pdfHash);
    assert.deepEqual(thisPdf.map((mail) => mail.to), ['contracts@meridian.example'], 'only the host copy went');
    assert.ok(!sentNow.some((mail) => mail.to === 'legal@voltline.example' || mail.to === supplierCopy.address), 'nothing went to the old address or the unconfirmed one');
    // Confirmed, and sent again: to the new address, with the snapshot refreshed on the record.
    await verify({ kind: 'SUPPLIER', tenantId: seed.tenantId, supplierId: voltline }, 'legal@voltline.example');
    const resent = await signing.retryDelivery(platform, as('pm'), drafted.agreementId, 1, supplierCopy.deliveryId, { reason: 'Main address confirmed' });
    assert.equal(resent.status, 'SENT');
    assert.equal(revision(drafted.agreementId, 1).recipients!.supplier.address, 'legal@voltline.example');
    assert.equal(hashBytes(attachmentOf(received.at(-1)!.data)!), revision(drafted.agreementId, 1).final!.pdfHash);
  });

  it('sends to an address changed and verified during signing, refreshing the recipient on the record', async () => {
    const pkg = awardedPackage('AGS', voltline);
    const drafted = await draft([pkg], voltline, [voltSigner.signatoryId]);
    await submitAndIssue(drafted.agreementId, 1);
    const issuedTo = revision(drafted.agreementId, 1).recipients!.supplier.address;
    await signAs(voltSigner.auth, drafted.agreementId, 1, 33);
    const gov = platform.context(seed.users.pm!.auth, `${seed.tenantId}-governance`, { source: 'WEB' });
    supplychain.updateSupplierContact(gov, voltline, { contactEmail: 'contracts-new@voltline.example' });
    await verify({ kind: 'SUPPLIER', tenantId: seed.tenantId, supplierId: voltline }, 'contracts-new@voltline.example');
    await signAs(hostSigner, drafted.agreementId, 1, 34);
    await signing.sweepAgreements(platform, { projectId: project });
    const executed = revision(drafted.agreementId, 1);
    assert.notEqual(issuedTo, 'contracts-new@voltline.example');
    assert.equal(executed.recipients!.supplier.address, 'contracts-new@voltline.example');
    const copy = executed.deliveries.find((delivery) => delivery.party === 'SUPPLIER')!;
    assert.equal(copy.status, 'SENT');
    assert.equal(copy.attempts.at(-1)!.address, 'contracts-new@voltline.example');
    assert.ok(executed.history.some((entry) => entry.action === 'recipient-review'));
  });
});

describe('a contract executed before the platform', () => {
  it('is verified by an authorised reviewer against its exact scope, and covers only that', async () => {
    const pkg = awardedPackage('AGM', voltline);
    const evidenceHash = await held('historic contract');
    const recorded = agreements.recordExecutedInstrument(platform, as('pm'), {
      route: 'HISTORIC', evidenceHash, executedOn: iso(-200), note: 'Signed on paper in May; scanned from the project file',
      supplierId: voltline, packageIds: [pkg], scopeKeys: { [pkg]: ['AGM-PULL'] },
      form: { name: 'NEC4 ECS', edition: '2017' }, jurisdiction: 'ENGLAND_AND_WALES', executionProfile: 'SIMPLE_CONTRACT',
      contractSumMinor: 90_000_00, vatBasis: 'Standard rate', startOn: iso(-200), finishOn: iso(100),
    }, key());
    assert.equal(recorded.status, 'REVIEW');
    assert.equal(blockedFor(pkg, ['AGM-PULL']).length, 1);
    assert.equal((await agreements.verifyExecutedInstrument(platform, ctxOf(commercial), recorded.agreementId, 1, { note: 'Checked against the signed original' })).status, 'EXECUTED');
    assert.deepEqual(blockedFor(pkg, ['AGM-PULL', 'AGM-JOINT']).map((finding) => finding.subject), ['AGM-JOINT']);
    await refused(() => agreements.recordExecutedInstrument(platform, ctxOf(voltSigner.auth), { route: 'HISTORIC', evidenceHash, executedOn: iso(-1), note: 'A supplier cannot record this', supplierId: voltline, packageIds: [pkg], form: { name: 'x', edition: '1' }, jurisdiction: 'ENGLAND_AND_WALES', executionProfile: 'SIMPLE_CONTRACT', contractSumMinor: 1, vatBasis: 'Standard rate', startOn: iso(-1), finishOn: iso(1) }, key()), 'SUPPLIER_SCOPE');
  });
});

describe('on the wire', () => {
  let server: import('node:http').Server;
  let base: string;
  before(async () => {
    const { createGateway } = await import('../src/api/gateway.ts');
    server = createGateway(platform);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  after(() => server.close());
  const token = async (auth: AuthContext) => (await import('../src/identity/auth.ts')).issueTokens({ actorId: auth.actorId, tenantId: auth.tenantId, partyId: auth.partyId, roles: auth.roles, mfaSatisfied: true }).accessToken;
  const call = async (auth: AuthContext, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(`${base}${path.replace(':projectId', project)}`, { method, headers: { Authorization: `Bearer ${await token(auth)}`, ...(body instanceof Buffer ? { 'content-type': 'image/png' } : { 'content-type': 'application/json' }), ...headers }, ...(body === undefined ? {} : { body: body instanceof Buffer ? body : JSON.stringify(body) }) });
    const type = response.headers.get('content-type') ?? '';
    return { status: response.status, headers: response.headers, json: type.includes('json') ? ((await response.json()) as Record<string, any>) : {}, bytes: type.includes('json') ? Buffer.alloc(0) : Buffer.from(await response.arrayBuffer()) };
  };

  it('serves the signature validation report to a party, and nobody else', async () => {
    const pkg = awardedPackage('AGL', voltline);
    const drafted = await draft([pkg], voltline, [voltSigner.signatoryId]);
    await submitAndIssue(drafted.agreementId, 1);
    const path = `/v1/subcontract-agreements/${drafted.agreementId}/revisions/1/signature-validation`;
    const party = await call(voltSigner.auth, 'GET', path);
    assert.equal(party.status, 200, JSON.stringify(party.json));
    assert.deepEqual(party.json.reports, [], 'no qualified signature on a simple agreement');
    assert.equal((await call(civilsSigner.auth, 'GET', path)).status, 404);
  });

  it('signs through the routes: session, upload with a crop, sign — and serves the PDF only to a party', async () => {
    const pkg = awardedPackage('AGW', voltline);
    const drafted = await draft([pkg], voltline, [voltSigner.signatoryId]);
    await submitAndIssue(drafted.agreementId, 1);
    const path = `/v1/subcontract-agreements/${drafted.agreementId}/revisions/1`;
    const mine = await call(voltSigner.auth, 'GET', '/v1/projects/:projectId/my-agreements');
    assert.equal(mine.status, 200);
    const listed = (mine.json.agreements as Array<{ agreementId: string; mySlot: { canSign: boolean }; consentText: string }>).find((entry) => entry.agreementId === drafted.agreementId)!;
    assert.equal(listed.mySlot.canSign, true);
    assert.match(listed.consentText, /Voltline Electrical Ltd/);
    const session = await call(voltSigner.auth, 'POST', `${path}/signing-sessions`, {});
    assert.equal(session.status, 201, JSON.stringify(session.json));
    const upload = await call(voltSigner.auth, 'POST', `${path}/signature-uploads?sessionId=${session.json.sessionId}&x=50&y=40&w=520&h=170`, signaturePng(21));
    assert.equal(upload.status, 201, JSON.stringify(upload.json));
    assert.equal(upload.headers.get('cache-control'), 'no-store');
    const signed = await call(voltSigner.auth, 'POST', `${path}/sign`, { signingSessionId: session.json.sessionId, artifactId: upload.json.artifactId, issuedPdfHash: session.json.pdfHash, consentTextVersion: session.json.consentTextVersion, consent: true }, { 'Idempotency-Key': key() });
    assert.equal(signed.status, 201, JSON.stringify(signed.json));
    assert.equal(signed.json.status, 'PARTIALLY_SIGNED');
    const unticked = await call(voltSigner.auth, 'POST', `${path}/sign`, { signingSessionId: session.json.sessionId, artifactId: upload.json.artifactId, issuedPdfHash: session.json.pdfHash, consentTextVersion: session.json.consentTextVersion, consent: false }, { 'Idempotency-Key': key() });
    assert.equal(unticked.status, 422);
    assert.equal(unticked.json.title, 'SIGNING_CONSENT_REQUIRED');

    const pdf = await call(voltSigner.auth, 'POST', `${path}/document.pdf`, { which: 'issued' });
    assert.equal(pdf.status, 200);
    assert.equal(hashBytes(pdf.bytes), revision(drafted.agreementId, 1).issued!.pdfHash);
    assert.equal((await call(civilsSigner.auth, 'POST', `${path}/document.pdf`, { which: 'issued' })).status, 404, 'another supplier is not told it exists');
    const annex = await call(voltSigner.auth, 'POST', `${path}/document.pdf`, { which: 'annex', annexId: 'ANX-1' });
    assert.equal(annex.status, 200, 'the supplier reads the annexes it is signing');
    assert.equal(hashBytes(annex.bytes), revision(drafted.agreementId, 1).annexes[0]!.evidenceHash);
    assert.equal((await call(civilsSigner.auth, 'GET', path)).status, 404);
    // The specification's paths: an agreement that does not exist, or is another tenancy's, is not there.
    assert.equal((await call(voltSigner.auth, 'GET', '/v1/subcontract-agreements/AGR-NOPE/revisions/1')).status, 404);
    assert.equal((await call(seed.users.pm!.auth, 'GET', path)).status, 200, 'the host reads it at the same path');
  });

  it('signs an advanced agreement through the routes: the challenge, the passkey answer, then the signature', async () => {
    const pkg = awardedPackage('AGP', voltline);
    const drafted = await draft([pkg], voltline, [voltSigner.signatoryId], { signatureLevel: 'ADVANCED' });
    await submitAndIssue(drafted.agreementId, 1);
    const path = `/v1/subcontract-agreements/${drafted.agreementId}/revisions/1`;
    const session = await call(voltSigner.auth, 'POST', `${path}/signing-sessions`, {});
    const upload = await call(voltSigner.auth, 'POST', `${path}/signature-uploads?sessionId=${session.json.sessionId}`, signaturePng(41));
    const basis = { signingSessionId: session.json.sessionId, artifactId: upload.json.artifactId, issuedPdfHash: session.json.pdfHash, consentTextVersion: session.json.consentTextVersion };
    const challenge = await call(voltSigner.auth, 'POST', `${path}/sign-challenge`, basis);
    assert.equal(challenge.status, 201, JSON.stringify(challenge.json));
    assert.equal(challenge.json.publicKey.userVerification, 'required');
    assert.equal((await call(civilsSigner.auth, 'POST', `${path}/sign-challenge`, basis)).status, 404, 'another supplier is not told it exists');
    const device = authenticator({ credentialId: `credential-${voltSigner.auth.actorId}`.padEnd(32, '0') });
    // The device registered for this signatory in the advanced block above signs here too; a fresh one is refused.
    const stranger = device.assert(challenge.json.publicKey.challenge, { signCount: 99 } as never);
    const refusedSign = await call(voltSigner.auth, 'POST', `${path}/sign`, { ...basis, consent: true, passkey: { ...stranger, binding: challenge.json.binding } }, { 'Idempotency-Key': key() });
    assert.equal(refusedSign.status, 401, 'an authenticator that does not hold the registered key does not sign');
    const again = await call(voltSigner.auth, 'POST', `${path}/sign-challenge`, basis);
    const malformed = await call(voltSigner.auth, 'POST', `${path}/sign`, { ...basis, consent: true, passkey: { binding: again.json.binding } }, { 'Idempotency-Key': key() });
    assert.equal(malformed.status, 400, 'a passkey answer missing its parts is refused by the schema');
    assert.equal(revision(drafted.agreementId, 1).signatures.length, 0);
  });

  it('never serves an agreement through the generic evidence routes to a supplier or a person who may not read awards', async () => {
    const hash = revision(AGR, 1).issued!.pdfHash;
    assert.equal((await call(civilsSigner.auth, 'GET', `/v1/evidence/${encodeURIComponent(hash)}`)).status, 404);
    assert.equal((await call(seed.users.safety!.auth, 'GET', `/v1/evidence/${encodeURIComponent(hash)}`)).status, 403);
    const register = await call(seed.users.safety!.auth, 'GET', '/v1/projects/:projectId/evidence');
    if (register.status === 200) {
      assert.ok(!JSON.stringify(register.json).includes('SUBCONTRACT_AGREEMENT_'), 'not listed');
    }
    assert.equal((await call(seed.users.safety!.auth, 'GET', '/v1/projects/:projectId/entities/AgreementSignatureArtifact')).status >= 400, true, 'signature records are not served by the generic read');
    // The commercial manager approves and issues agreements, so reads them (Commercial-L3).
    assert.equal((await call(commercial, 'GET', '/v1/projects/:projectId/subcontract-agreements')).status, 200);
    const awards = await call(commercial, 'GET', '/v1/projects/:projectId/evidence');
    assert.equal(awards.status, 200);
    assert.ok(JSON.stringify(awards.json).includes('SUBCONTRACT_AGREEMENT_EXECUTED'));
  });

  it('serves an executed subcontract from procurement only to award readers, never to another supplier', async () => {
    const bytes = Buffer.from(`%PDF-1.4 executed subcontract ${randomUUID()}`);
    const hash = hashBytes(bytes);
    platform.ledger.commit({ tenantId: seed.tenantId, projectId: project, actor: { refType: 'User', refId: seed.users.pm!.id }, source: 'WEB', correlationId: `fixture-${randomUUID()}`, eventType: 'EVIDENCE_REGISTERED', entity: { refType: 'EvidenceItem', refId: `EV-${randomUUID()}` }, nextState: { type: 'EXECUTED_SUBCONTRACT', hash, description: 'Executed subcontract SC-9', linkedEntities: [], capturedAt: new Date().toISOString(), capturedBy: seed.users.pm!.id } });
    await platform.evidence.store(seed.tenantId, hash, bytes, 'application/pdf');
    assert.equal((await call(civilsSigner.auth, 'GET', `/v1/evidence/${encodeURIComponent(hash)}`)).status, 404);
    assert.equal((await call(seed.users.safety!.auth, 'GET', `/v1/evidence/${encodeURIComponent(hash)}`)).status, 403);
    assert.equal((await call(commercial, 'GET', `/v1/evidence/${encodeURIComponent(hash)}`)).status, 200);
  });

  it('serves the CDE’s contracts area to award readers and a supplier its own, never to the design roles or the generic read', async () => {
    const host = await call(commercial, 'GET', '/v1/projects/:projectId/cde/contracts');
    assert.equal(host.status, 200);
    assert.ok((host.json.contracts as unknown[]).length > 0);
    const north = await call(civilsSigner.auth, 'GET', '/v1/projects/:projectId/cde/contracts');
    assert.equal(north.status, 200);
    assert.ok((north.json.contracts as Array<{ supplierId: string }>).every((entry) => entry.supplierId === civils));
    assert.equal((await call(seed.users.designer!.auth, 'GET', '/v1/projects/:projectId/cde/contracts')).status, 403);
    assert.equal((await call(seed.users.designer!.auth, 'GET', '/v1/projects/:projectId/cde')).status, 200, 'the design register is still theirs');
    assert.ok((await call(seed.users.designer!.auth, 'GET', '/v1/projects/:projectId/entities/ContractContainer')).status >= 400, 'not through the generic read');
    assert.ok((await call(civilsSigner.auth, 'GET', '/v1/projects/:projectId/entities/ContractContainer')).status >= 400);
  });

  it('signs a qualified agreement by uploading the .p7s, and serves the container to a party only', async () => {
    const pkg = awardedPackage('AGT', voltline);
    const drafted = await draft([pkg], voltline, [voltSigner.signatoryId], { signatureLevel: 'QUALIFIED' });
    await submitAndIssue(drafted.agreementId, 1);
    const path = `/v1/subcontract-agreements/${drafted.agreementId}/revisions/1`;
    const issued = (await call(voltSigner.auth, 'POST', `${path}/document.pdf`, { which: 'issued' })).bytes;
    const session = await call(voltSigner.auth, 'POST', `${path}/signing-sessions`, {});
    const p7s = qtsp.sign(issued, qtsp.issue('Kim Lowe'));
    const upload = (auth: AuthContext, bytes: Buffer, sessionId: string) =>
      fetch(`${base}${path}/qualified-signatures?sessionId=${sessionId}`, { method: 'POST', headers: { Authorization: '', 'content-type': 'application/pkcs7-signature', 'Idempotency-Key': key() }, body: bytes }).then(async (response) => ({ status: response.status, json: (await response.json()) as Record<string, unknown> }));
    const withToken = async (auth: AuthContext, bytes: Buffer, sessionId: string) => {
      const response = await fetch(`${base}${path}/qualified-signatures?sessionId=${sessionId}`, { method: 'POST', headers: { Authorization: `Bearer ${await token(auth)}`, 'content-type': 'application/pkcs7-signature', 'Idempotency-Key': key() }, body: bytes });
      return { status: response.status, json: (await response.json()) as Record<string, unknown> };
    };
    assert.equal((await upload(voltSigner.auth, p7s, String(session.json.sessionId))).status, 401, 'signed in or not at all');
    const wrong = await withToken(voltSigner.auth, qtsp.sign(Buffer.from('another document'), qtsp.issue('Kim Lowe')), String(session.json.sessionId));
    assert.equal(wrong.status, 422);
    assert.equal(wrong.json.title, 'QUALIFIED_SIGNATURE_WRONG_DOCUMENT');
    const signed = await withToken(voltSigner.auth, p7s, String(session.json.sessionId));
    assert.equal(signed.status, 201, JSON.stringify(signed.json));
    assert.equal(signed.json.status, 'PARTIALLY_SIGNED');
    assert.equal((await call(voltSigner.auth, 'POST', `${path}/document.pdf`, { which: 'container' })).status, 404, 'no container before it is executed');
  });

  it('publishes the seal certificate and checks a held PDF for anyone, keeping nothing', async () => {
    const seal = (await (await fetch(`${base}/v1/agreement-seal`)).json()) as Record<string, string | boolean>;
    assert.equal(seal.configured, true);
    assert.equal(seal.fingerprint256, platform.seal.describe().fingerprint256);
    assert.match(String(seal.certificatePem), /^-----BEGIN CERTIFICATE-----/);
    const file = await fetch(`${base}/v1/agreement-seal/certificate`);
    assert.equal(file.status, 200);
    assert.equal(new X509Certificate(Buffer.from(await file.arrayBuffer())).fingerprint256, seal.fingerprint256, 'the file is the seal’s certificate');
    const page = await fetch(`${base}/v1/agreement-seal/verify`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), new RegExp(String(seal.fingerprint256)));

    const executed = (await signing.agreementPdf(platform, ctxOf(civilsSigner.auth), AGR, 1, 'executed')).bytes;
    const check = async (bytes: Buffer) => {
      const response = await fetch(`${base}/v1/agreement-seal/verify`, { method: 'POST', headers: { 'content-type': 'application/pdf' }, body: bytes });
      return { status: response.status, body: (await response.json()) as Record<string, unknown> };
    };
    const good = await check(executed);
    assert.equal(good.status, 200, JSON.stringify(good.body));
    assert.equal(good.body.sealedByThisPlatform, true);
    assert.equal(good.body.answer, 'Sealed by this platform, and unchanged since.');
    assert.equal(good.body.sha256, revision(AGR, 1).final!.pdfHash.replace(/^sha256:/, ''));
    assert.match(String(good.body.reason), new RegExp(`${revision(AGR, 1).reference} revision 1, executed`));
    const altered = Buffer.from(executed);
    altered[400] = altered[400]! ^ 1;
    const broken = await check(altered);
    assert.equal(broken.body.valid, false);
    assert.equal(broken.body.sealedByThisPlatform, false);
    assert.match(String(broken.body.answer), /broken/);
    // Sealed intact by somebody else's certificate is said to be exactly that.
    const stranger = sealIdentity();
    const otherSeal = await check(await new AgreementSeal(stranger.keyPem, stranger.certPem).seal(revisionPdfUnsealed(executed), { name: 'Someone else', reason: 'Not ours' }));
    assert.equal(otherSeal.body.valid, true);
    assert.equal(otherSeal.body.sealedByThisPlatform, false);
    assert.equal((await check(Buffer.from('not a pdf'))).status, 422);
    const unsealed = await check(revisionPdfUnsealed(executed));
    assert.equal(unsealed.body.sealed, false);
    assert.equal(unsealed.body.answer, 'This PDF carries no seal.');
  });

  it('asks for a deliberate press on the verification page, and confirms on the post', async () => {
    const page = await fetch(`${base}/v1/organisation-email/verify?token=abc`);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /<form method="post" action="\/v1\/organisation-email\/verify">/);
    const bad = await fetch(`${base}/v1/organisation-email/verify`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'token=abc.def' });
    assert.match(await bad.text(), /Not confirmed/);
  });
});

describe('the host’s own main address', () => {
  it('is unverified once changed on the organisation profile, and nothing can be issued until it is confirmed', async () => {
    setIssuerProfile(platform, seed.users.admin!.auth, { issuer: { contact: { phone: '', email: 'legal@meridian.example', web: '' } } });
    const status = orgEmail.mainEmailStatus(platform, { kind: 'HOST', tenantId: seed.tenantId });
    assert.equal(status.address, 'legal@meridian.example');
    assert.equal(status.verified, false);
    const pkg = awardedPackage('AGZ', voltline);
    const drafted = await draft([pkg], voltline, [voltSigner.signatoryId]);
    const findings = await agreements.issueFindings(platform, as('pm'), revision(drafted.agreementId, 1));
    assert.ok(findings.some((finding) => finding.code === 'RECIPIENT_UNVERIFIED' && finding.subject === 'Meridian Infrastructure Ltd'));
    await verify({ kind: 'HOST', tenantId: seed.tenantId }, 'legal@meridian.example');
    assert.ok(!(await agreements.issueFindings(platform, as('pm'), revision(drafted.agreementId, 1))).some((finding) => finding.code === 'RECIPIENT_UNVERIFIED' && finding.subject === 'Meridian Infrastructure Ltd'));
  });
});
