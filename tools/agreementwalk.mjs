/**
 * The subcontract agreement screens, driven in a real browser.
 *
 * The demonstration tenancy does not hold subcontractor coordination, so the
 * walks that run against it (`refusals.mjs`, `a11y.mjs`, `screenreader.mjs`)
 * never reach these screens. This one builds its own: a seeded platform in
 * this process, a package awarded to a supplier, a signatory appointed and
 * bound, both main addresses verified through a mail relay that answers like
 * one, and an agreement issued. Then, as the people themselves:
 *
 * - the supplier's signatory opens My Work → Agreements to sign, reads it,
 *   photographs a signature, crops it, sees it rebuilt, ticks the statement
 *   and is told it is signed — with nothing of the scan left in storage;
 * - the host's signatory signs last on Coordination → Agreements, the
 *   executed PDF is made and both copies are sent;
 * - every host action and form opens without a script error, as the PM and as
 *   the commercial manager who approves;
 * - My Work reflows at 360px.
 *
 *   npm install --no-save playwright-core
 *   node tools/agreementwalk.mjs
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
let chromium;
try {
  ({ chromium } = await import('playwright-core'));
} catch {
  process.stderr.write('This tool needs a browser driver, which is not a project dependency.\n  npm install --no-save playwright-core\n');
  process.exit(1);
}
process.env.LOG_LEVEL ??= 'error';
const { createGateway } = await import('../backend/src/api/gateway.ts');
const { config } = await import('../backend/src/config.ts');
const invitation = await import('../backend/src/domain/invitation.ts');
const orgEmail = await import('../backend/src/domain/orgemail.ts');
const structure = await import('../backend/src/domain/structure.ts');
const agreements = await import('../backend/src/domain/subcoord/agreements.ts');
const signing = await import('../backend/src/domain/subcoord/agreementsigning.ts');
const packages = await import('../backend/src/domain/subcoord/packages.ts');
const { EvidenceStore, hashBytes } = await import('../backend/src/evidence/store.ts');
const { setIssuerProfile } = await import('../backend/src/group/profile.ts');
const { issueTokens } = await import('../backend/src/identity/auth.ts');
const { Platform } = await import('../backend/src/platform.ts');
const { authOf, seedDemoProject } = await import('../backend/src/seed.ts');
const { encodeGreyPng } = await import('../backend/src/signing/handwritten.ts');
const { AgreementSeal, verifySeal } = await import('../backend/src/signing/pades.ts');
const { passkeysFor } = await import('../backend/src/identity/passkeys.ts');
const { padesSign, qualifiedTrustService, sealIdentity } = await import('../backend/tests/helpers.ts');
const { QualifiedTrust } = await import('../backend/src/signing/cades.ts');
const { readFileSync } = await import('node:fs');
const SHOTS = process.env.WALK_SHOTS;

const received = [];
const relay = createServer((socket) => {
  let dataMode = false; let message = ''; let to = '';
  socket.setEncoding('utf8'); socket.write('220 t ESMTP\r\n');
  socket.on('data', (chunk) => {
    if (dataMode) { message += chunk; if (message.includes('\r\n.\r\n')) { dataMode = false; received.push({ to, data: message }); message = ''; socket.write('250 Ok\r\n'); } return; }
    for (const line of chunk.split('\r\n').filter(Boolean)) {
      const verb = line.split(' ')[0].toUpperCase();
      if (verb === 'EHLO') socket.write('250-t\r\n250 SIZE 40960000\r\n');
      else if (verb === 'RCPT') { to = /<([^>]+)>/.exec(line)?.[1] ?? ''; socket.write('250 Ok\r\n'); }
      else if (verb === 'DATA') { dataMode = true; socket.write('354 go\r\n'); }
      else if (verb === 'QUIT') { socket.write('221 Bye\r\n'); socket.end(); }
      else socket.write('250 Ok\r\n');
    }
  });
  socket.on('error', () => {});
});
await new Promise((r) => relay.listen(0, '127.0.0.1', r));
Object.assign(config.smtp, { host: '127.0.0.1', port: relay.address().port, requireTls: false, secure: false, user: '', pass: '' });

// Sealed, as a deployment with AGREEMENT_SEAL_KEY_PEM and AGREEMENT_SEAL_CERT_PEM is.
const sealKeys = sealIdentity();
// And trusting a qualified trust service, as one with QUALIFIED_TRUST_ANCHORS_PEM does.
const qtsp = qualifiedTrustService({ crlUrl: 'http://crl.qtsp.example/ca.crl' });
const platform = new Platform(undefined, new EvidenceStore(join(mkdtempSync(join(tmpdir(), 'agwalk-')), 'store')), undefined, new AgreementSeal(sealKeys.keyPem, sealKeys.certPem), new QualifiedTrust(qtsp.anchorPem, async () => qtsp.crl()));
const seed = await seedDemoProject(platform);
const gov = platform.context(seed.users.admin.auth, `${seed.tenantId}-governance`, { source: 'WEB' });
const portfolioId = String(platform.ledger.listByTenant(seed.tenantId, 'Portfolio')[0].state.id);
const project = structure.createProject(gov, { portfolioId, name: 'Substation W', sectorType: 'ENERGY', assetType: 'Substation', location: { continentCode: 'EU', countryCode: 'GB', city: 'Stafford' }, contractValueMinor: 2_000_000_00, currency: 'GBP', plannedStart: '2026-06-01', plannedCompletion: '2027-12-17', startingPhase: 'CONSTRUCTION', startingPhaseReason: 'Joins on site for the walk' }).projectId;
const commercial = authOf(platform, platform.createUser({ tenantId: seed.tenantId, name: 'Femi Okoro', email: 'commercial-walk@meridian.example', roles: ['COMMERCIAL_MANAGER'] }).id);
platform.setModuleGrant({ moduleId: 'SUBCONTRACTOR_COORDINATION', tenantId: seed.tenantId, status: 'ACTIVE', reason: 'Walk', decidedBy: seed.users.operator.id });
platform.wallet(seed.tenantId).topUp(1_000_000, 'Walk');
setIssuerProfile(platform, seed.users.admin.auth, { issuer: { registeredName: 'Meridian Infrastructure Ltd', registrationNo: '01234567', contact: { phone: '', email: 'contracts@meridian.example', web: '' } }, signatories: [{ userId: seed.users.owner.id, title: 'Managing Director', documents: ['contract'] }] });
const ctxOf = (auth, version) => platform.context({ authenticatedAt: Date.now(), ...auth }, project, { source: 'WEB', ...(version === undefined ? {} : { expectedVersion: version }) });
const v = (refType, id) => platform.ledger.get({ refType, refId: id }).version;
const key = () => randomUUID();
const civils = String(platform.ledger.listByTenant(seed.tenantId, 'Supplier').find((r) => r.state.partyId === 'SUP-NORTHSTONE').refId);
const held = async (label) => { const b = Buffer.from(`%PDF-1.4 ${label} ${randomUUID()}`); const h = hashBytes(b); await platform.evidence.store(seed.tenantId, h, b, 'application/pdf'); return h; };
const verify = async (subject, address) => {
  await orgEmail.requestVerification(platform, platform.context(seed.users.pm.auth, `${seed.tenantId}-governance`, { source: 'WEB' }), subject);
  const mail = [...received].reverse().find((e) => e.to === address);
  const d = mail.data.replace(/=\r\n/g, '').replace(/=([0-9A-F]{2})/g, (_m, x) => String.fromCharCode(parseInt(x, 16)));
  orgEmail.confirmVerification(platform, decodeURIComponent(/token=([^\s]+)/.exec(d)[1]));
};
const pm = seed.users.pm.auth;
const { packageId } = structure.createScopePackage(ctxOf(pm), { name: 'Walk civils', discipline: 'Civils', scopeOfWorks: 'x', inclusions: [], exclusions: [], acceptanceCriteria: [], estimatedValueMinor: 0, designResponsibility: 'CONTRACTOR' });
packages.profilePackage(ctxOf(pm), packageId, { code: 'WLK', trade: 'Civils', ownerName: 'Priya', locations: ['Site'] });
packages.draftScope(ctxOf(pm), packageId, { basedOn: 0, units: [{ key: 'WLK-DUCT', deliverable: 'Duct run', location: 'Site / walk', workType: 'INSTALL', acceptanceCriteria: ['Mandrel'] }] });
packages.issueScope(ctxOf(pm), packageId);
packages.assignScope(ctxOf(pm), { packageId, scopeKey: 'WLK-DUCT', role: 'EXECUTE', supplierId: civils, primaryName: 'Dan', from: new Date(Date.now() - 86400000).toISOString() });
packages.transitionPackage(ctxOf(pm, v('ScopePackage', packageId)), packageId, 'review', {}, key());
packages.transitionPackage(ctxOf(commercial, v('ScopePackage', packageId)), packageId, 'award', { supplierId: civils }, key());
const evidence = await held('authority');
const appointed = signing.appointSignatory(platform, ctxOf(commercial), { supplierId: civils, name: 'Dan Hale', email: 'dan.walk@northstone.example', capacity: 'Director', evidenceHash: evidence }, key());
const accepted = invitation.acceptInvitation(platform, ctxOf(pm), { invitationId: appointed.invitationId });
signing.bindSignatoryOnAcceptance(ctxOf(pm), appointed.invitationId, accepted.userId);
await verify({ kind: 'HOST', tenantId: seed.tenantId }, 'contracts@meridian.example');
await verify({ kind: 'SUPPLIER', tenantId: seed.tenantId, supplierId: civils }, String(platform.ledger.get({ refType: 'Supplier', refId: civils }).state.contactEmail));
const drafted = agreements.draftAgreement(platform, ctxOf(pm), { supplierId: civils, packageIds: [packageId], form: { name: 'JCT DBSub/C', edition: '2016' }, jurisdiction: 'ENGLAND_AND_WALES', executionProfile: 'SIMPLE_CONTRACT', signatureLevel: 'ADVANCED', contractSumMinor: 120_000_00, vatBasis: 'Reverse charge', startOn: '2027-01-04', finishOn: '2027-06-30', sections: { CHANGES: { applicable: true, lines: ['Variations by PM instruction'] }, DELIVERY: { applicable: true, lines: ['Site rules v4'] } }, annexes: [{ title: 'Conditions', kind: 'CONDITIONS', evidenceHash: await held('conditions'), precedence: 1 }], hostSignatoryUserId: seed.users.owner.id, hostCapacity: 'Managing Director', supplierSignatoryIds: [appointed.signatoryId] }, key());
agreements.reviewAgreement(ctxOf(pm, v('SubcontractAgreement', `${drafted.agreementId}-v1`)), drafted.agreementId, 1, 'submit', {}, key());
// Issued once both signatories have a passkey, which they add in the browser below.

const server = createGateway(platform);
await new Promise((r) => server.listen(0, '127.0.0.1', r));
// localhost rather than the address: a passkey's relying party is a host name, never an IP address.
const base = `http://localhost:${server.address().port}`;
config.publicBaseUrl = base;

// A photographed signature: dark stroke on grey paper, written as a file the browser picks.
const w = 900, h = 360; const px = new Uint8Array(w * h);
for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) px[y * w + x] = Math.abs(y - (180 + 50 * Math.sin(x / 35))) < 4 && x > 150 && x < 750 ? 30 : 220 + ((x * 7 + y * 3) % 20);
const sigFile = join(mkdtempSync(join(tmpdir(), 'agwalk-sig-')), 'signature.png');
writeFileSync(sigFile, encodeGreyPng(w, h, px));

const browser = await chromium.launch({ ...(existsSync(process.env.CHROMIUM_PATH ?? '/opt/pw-browsers/chromium') ? { executablePath: process.env.CHROMIUM_PATH ?? '/opt/pw-browsers/chromium' } : {}), args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] });
const results = [];
const ok = (what) => { results.push(`ok      ${what}`); console.log(`ok      ${what}`); };
const bad = (what, why) => { results.push(`FAILED  ${what}: ${why}`); console.log(`FAILED  ${what}: ${why}`); };

async function asUser(userId) {
  const user = platform.user(userId);
  const tokens = issueTokens({ actorId: user.id, tenantId: user.tenantId, partyId: user.partyId, roles: user.roles, mfaSatisfied: true });
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.addInitScript(([s]) => { try { localStorage.setItem('construx.session', s); } catch {} }, [JSON.stringify({ accessToken: tokens.accessToken, refreshToken: tokens.refreshToken, user: { id: user.id, name: user.name, email: user.email, roles: user.roles, tenantId: user.tenantId, partyId: user.partyId }, projectId: project, projectClosed: false })]);
  const page = await context.newPage();
  // The person's device: a platform authenticator that verifies them (as a fingerprint or PIN would).
  const cdp = await context.newCDPSession(page);
  await cdp.send('WebAuthn.enable');
  await cdp.send('WebAuthn.addVirtualAuthenticator', { options: { protocol: 'ctap2', transport: 'internal', hasResidentKey: true, hasUserVerification: true, isUserVerified: true, automaticPresenceSimulation: true } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e)));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  return { page, context, errors };
}

/** Security → Add a passkey, as the person, on their device. */
async function addPasskey(who, userId, label) {
  await who.page.goto(`${base}/app/security`, { waitUntil: 'domcontentloaded' });
  await who.page.waitForSelector('[data-passkey]', { timeout: 30000 });
  who.page.once('dialog', (dialog) => dialog.accept(label));
  await who.page.click('[data-passkey]');
  for (let i = 0; i < 40 && passkeysFor(userId).length === 0; i++) await new Promise((r) => setTimeout(r, 250));
  return passkeysFor(userId).length === 1;
}

try {
  // Advanced signatures: each signatory first adds a passkey on their own device; then the agreement can be issued.
  const s = await asUser(accepted.userId);
  const o = await asUser(seed.users.owner.id);
  const blocked = (await agreements.issueFindings(platform, ctxOf(commercial), agreements.revisionOf(ctxOf(pm), drafted.agreementId, 1))).filter((finding) => finding.code === 'SIGNATORY_NO_PASSKEY').length;
  if (blocked === 2) ok('an advanced agreement cannot be issued while its signatories have no passkey'); else bad('passkey findings', String(blocked));
  if (await addPasskey(s, accepted.userId, 'Dan’s phone')) ok('the supplier signatory adds a passkey under Security'); else bad('supplier passkey', 'none registered');
  if (await addPasskey(o, seed.users.owner.id, 'Office laptop')) ok('the host signatory adds a passkey under Security'); else bad('host passkey', 'none registered');
  await agreements.issueAgreement(platform, ctxOf(commercial, v('SubcontractAgreement', `${drafted.agreementId}-v1`)), drafted.agreementId, 1, key());

  // Supplier signatory: My Work → Agreements to sign → Sign.
  await s.page.goto(`${base}/app/mywork`, { waitUntil: 'domcontentloaded' });
  await s.page.waitForSelector('text=Agreements to sign', { timeout: 30000 });
  ok('the supplier signatory sees Agreements to sign');
  if (SHOTS) await s.page.screenshot({ path: join(SHOTS, 'walk-mywork.png') });
  await s.page.click('[data-a-read]');
  await s.page.waitForSelector('.modal-host >> text=Scope covered');
  ok('reads the summary with its scope');
  await s.page.click('.modal-host [data-close]');
  await s.page.click('[data-a-sign]');
  await s.page.waitForSelector('.modal-host [data-sig-file]');
  ok('the signing panel opens on a step-up-fresh session');
  await s.page.waitForSelector('.modal-host >> text=Passkey ready', { timeout: 10000 });
  ok('the panel says the signature is advanced and the passkey is ready');
  await s.page.setInputFiles('.modal-host [data-sig-file]', sigFile);
  await s.page.waitForSelector('.modal-host [data-sig-canvas]', { state: 'visible' });
  const box = (await s.page.locator('.modal-host [data-sig-canvas]').boundingBox());
  await s.page.mouse.move(box.x + box.width * 0.1, box.y + box.height * 0.2);
  await s.page.mouse.down();
  await s.page.mouse.move(box.x + box.width * 0.9, box.y + box.height * 0.8, { steps: 5 });
  await s.page.mouse.up();
  await s.page.click('.modal-host [data-sig-use]');
  await s.page.waitForSelector('.modal-host img[alt="Your signature as it will be placed"]', { timeout: 20000 });
  ok('crops, uploads, and shows the rebuilt signature');
  const disabledBefore = await s.page.locator('.modal-host [data-sig-consent]').isDisabled();
  if (disabledBefore) bad('consent enabled after preview', 'still disabled'); else ok('the statement can be ticked once the preview is shown');
  await s.page.locator('.modal-host [data-sig-consent]').scrollIntoViewIfNeeded();
  if (SHOTS) await s.page.screenshot({ path: join(SHOTS, 'walk-sign.png') });
  await s.page.check('.modal-host [data-sig-consent]');
  await s.page.waitForSelector('.modal-host >> text=Signed at', { timeout: 20000 });
  ok('ticking the statement signs, with a timestamped acknowledgement');
  const record = agreements.revisionOf(ctxOf(pm), drafted.agreementId, 1);
  if (record.status === 'PARTIALLY_SIGNED' && record.signatures.length === 1 && record.signatures[0].party === 'SUPPLIER') ok('the record holds one supplier signature'); else bad('record', `${record.status} ${record.signatures.length}`);
  if (record.signatures[0]?.level === 'ADVANCED' && record.signatures[0].passkey?.userVerified && JSON.parse(record.signatures[0].passkey.binding).imageHash === record.signatures[0].imageHash) ok('the browser’s passkey confirmed exactly this signature, with the person verified'); else bad('advanced evidence', JSON.stringify(record.signatures[0]?.level));
  const storage = await s.page.evaluate(() => JSON.stringify({ local: Object.keys(localStorage), session: Object.keys(sessionStorage) }));
  if (/sig|signature/i.test(storage)) bad('nothing of the scan kept in storage', storage); else ok('nothing of the scan is kept in browser storage');
  await s.page.click('.modal-host [data-close]');
  if (s.errors.length) bad('supplier page errors', s.errors.join(' | ')); else ok('no script errors on the supplier side');
  await s.context.close();

  // Host signatory: Coordination → Agreements → Sign; then finalisation and delivery.
  await o.page.goto(`${base}/app/coordination`, { waitUntil: 'domcontentloaded' });
  await o.page.waitForSelector('h2:has-text("Agreements")', { timeout: 40000 });
  ok('the host sees the Agreements card');
  if (SHOTS) await o.page.screenshot({ path: join(SHOTS, 'walk-host.png') });
  await o.page.click('[data-ag="sign"]');
  await o.page.waitForSelector('.modal-host [data-sig-file]');
  await o.page.setInputFiles('.modal-host [data-sig-file]', sigFile);
  await o.page.click('.modal-host [data-sig-use]');
  await o.page.waitForSelector('.modal-host img[alt="Your signature as it will be placed"]', { timeout: 20000 });
  await o.page.check('.modal-host [data-sig-consent]');
  await o.page.waitForSelector('.modal-host >> text=Every party has signed', { timeout: 20000 });
  ok('the host signs last and is told the executed PDF is being made');
  for (let i = 0; i < 40; i++) { if (agreements.revisionOf(ctxOf(pm), drafted.agreementId, 1).status === 'EXECUTED' && agreements.revisionOf(ctxOf(pm), drafted.agreementId, 1).deliveries.every((d) => d.status !== 'PENDING')) break; await new Promise((r) => setTimeout(r, 250)); }
  const executed = agreements.revisionOf(ctxOf(pm), drafted.agreementId, 1);
  if (executed.status === 'EXECUTED' && executed.deliveries.length === 2 && executed.deliveries.every((d) => d.status === 'SENT')) ok('finalised by the sign route and both copies sent'); else bad('executed', `${executed.status} ${JSON.stringify(executed.deliveries.map((d) => d.status))}`);
  const executedPdf = await signing.agreementPdf(platform, ctxOf(pm), drafted.agreementId, 1, 'executed');
  const sealCheck = verifySeal(executedPdf.bytes);
  if (sealCheck.valid && sealCheck.fingerprint256 === executed.final?.seal?.fingerprint256 && executed.signatures.every((entry) => entry.level === 'ADVANCED')) ok('both signed by passkey, and the executed PDF carries a seal that verifies'); else bad('sealed and advanced', JSON.stringify(sealCheck));
  await o.page.click('.modal-host [data-close]');
  await o.page.waitForTimeout(1500);
  await o.page.reload({ waitUntil: 'domcontentloaded' });
  await o.page.waitForSelector('text=Delivery of executed agreements', { timeout: 30000 });
  await o.page.waitForTimeout(2500);
  await o.page.locator('h2:has-text("Agreements")').scrollIntoViewIfNeeded();
  ok('the host sees both deliveries');
  if (SHOTS) await o.page.screenshot({ path: join(SHOTS, 'walk-host-executed.png') });
  // The host's own main address, changed from the Agreements card: saved on the organisation profile, and unverified until confirmed.
  try {
    await o.page.locator('[data-ag-host-contact]').click();
    await o.page.waitForSelector('.modal-host >> text=Change your company’s main address', { timeout: 15000 });
    await o.page.fill('.modal-host [name="email"]', 'not an address');
    await o.page.locator('.modal-host button', { hasText: 'Save' }).click();
    await o.page.waitForSelector('.modal-host >> text=An e-mail address, such as', { timeout: 10000 });
    await o.page.fill('.modal-host [name="email"]', 'legal@meridian.example');
    await o.page.locator('.modal-host button', { hasText: 'Save' }).click();
    for (let i = 0; i < 40 && orgEmail.savedMainEmail(platform, { kind: 'HOST', tenantId: seed.tenantId }).address !== 'legal@meridian.example'; i++) await new Promise((r) => setTimeout(r, 250));
    const status = orgEmail.mainEmailStatus(platform, { kind: 'HOST', tenantId: seed.tenantId });
    if (status.address !== 'legal@meridian.example' || status.verified) throw new Error(JSON.stringify(status));
    ok('changes the company’s own main address, refusing one that is not an address, and it is unverified until confirmed');
  } catch (error) {
    bad('changes the company’s own main address', error instanceof Error ? error.message.split('\n')[0] : error);
  }
  await o.context.close();
  // A second agreement left in draft, and every host button and form opened once as the PM.
  const second = agreements.draftAgreement(platform, ctxOf(pm), { supplierId: civils, packageIds: [packageId], form: { name: 'JCT DBSub/C', edition: '2016' }, jurisdiction: 'ENGLAND_AND_WALES', executionProfile: 'DEED', contractSumMinor: 1000, vatBasis: 'Reverse charge', startOn: '2027-01-04', finishOn: '2027-06-30', sections: { CHANGES: { applicable: true, lines: ['x'] }, DELIVERY: { applicable: true, lines: ['y'] } }, annexes: [{ title: 'Conditions', kind: 'CONDITIONS', evidenceHash: await held('c2'), precedence: 1 }], hostSignatoryUserId: seed.users.owner.id, hostCapacity: 'MD', supplierSignatoryIds: [appointed.signatoryId] }, key());
  const p2 = await asUser(seed.users.pm.id);
  await p2.page.goto(`${base}/app/coordination`, { waitUntil: 'domcontentloaded' });
  await p2.page.waitForSelector('h2:has-text("Agreements")', { timeout: 40000 });
  await p2.page.waitForTimeout(1500);
  const openAndClose = async (selector, expect) => {
    await p2.page.locator(selector).first().click();
    await p2.page.waitForSelector(`.modal-host >> text=${expect}`, { timeout: 15000 });
    await p2.page.locator('.modal-host [data-close]').first().click();
    await p2.page.waitForTimeout(300);
  };
  for (const [selector, expect] of [
    ['[data-ag="read"]', 'Scope covered'],
    ['[data-ag="findings"]', 'Executed outside the platform'],
    ['[data-ag="submit"]', 'Put SA-0002 revision 1 up for review'],
    ['[data-ag="revise"]', 'Revise SA-0001'],
    ['[data-ag="dispute"]', 'Dispute the coverage'],
    ['[data-ag-draft]', 'Draft a subcontract agreement'],
    ['[data-ag-historic]', 'Record a contract signed before the platform'],
    ['[data-ag-contact]', 'Change the supplier'],
  ]) {
    try { await openAndClose(selector, expect); ok(`opens ${selector}`); } catch (error) { bad(`opens ${selector}`, error instanceof Error ? error.message.split('\n')[0] : error); }
  }
  // Change the draft: the form opens filled in, and saving keeps the held conditions and moves the record on.
  try {
    await p2.page.locator('[data-ag="edit"]').first().click();
    await p2.page.waitForSelector('.modal-host >> text=Change SA-0002 revision 1', { timeout: 15000 });
    const filled = await p2.page.locator('.modal-host [name="formName"]').inputValue();
    if (filled !== 'JCT DBSub/C') throw new Error(`the form opened with “${filled}”`);
    await p2.page.fill('.modal-host [name="hostCapacity"]', 'Chief Executive');
    await p2.page.locator('.modal-host button', { hasText: 'Save' }).click();
    for (let i = 0; i < 40 && agreements.revisionOf(ctxOf(pm), second.agreementId, 1).hostCapacity !== 'Chief Executive'; i++) await new Promise((r) => setTimeout(r, 250));
    const changed = agreements.revisionOf(ctxOf(pm), second.agreementId, 1);
    if (changed.hostCapacity !== 'Chief Executive' || changed.annexes.length !== 1 || changed.annexes[0].kind !== 'CONDITIONS') throw new Error(JSON.stringify({ capacity: changed.hostCapacity, annexes: changed.annexes }));
    ok('changes a draft from its filled-in form, keeping the held conditions');
  } catch (error) {
    bad('changes a draft', error instanceof Error ? error.message.split('\n')[0] : error);
  }
  await p2.context.close();
  // The commercial manager approves agreements, so reads them.
  const c = await asUser(commercial.actorId);
  await c.page.goto(`${base}/app/coordination`, { waitUntil: 'domcontentloaded' });
  try {
    await c.page.waitForSelector('h2:has-text("Agreements")', { timeout: 40000 });
    ok('the commercial manager who approves sees the Agreements card');
  } catch (error) {
    bad('the commercial manager sees the Agreements card', error instanceof Error ? error.message.split('\n')[0] : error);
  }
  try {
    await c.page.waitForSelector('text=Filed in the CDE', { timeout: 20000 });
    ok('the executed agreement says it is filed in the CDE');
  } catch (error) {
    bad('filed in the CDE on the Agreements card', error instanceof Error ? error.message.split('\n')[0] : error);
  }
  // The CDE screen: the contracts area to the commercial manager, with the executed PDF.
  await c.page.goto(`${base}/app/design`, { waitUntil: 'domcontentloaded' });
  try {
    await c.page.waitForSelector('[data-cde-contracts] h2:has-text("Contracts in the CDE")', { timeout: 40000 });
    const row = c.page.locator(`[data-cde-contracts] tr:has-text("${executed.reference}")`);
    if ((await row.count()) !== 1) throw new Error(`expected one container row for ${executed.reference}, found ${await row.count()}`);
    const [file] = await Promise.all([c.page.waitForEvent('download', { timeout: 20000 }), row.locator('[data-cde-contract]').click()]);
    if (!/executed\.pdf$/.test(file.suggestedFilename())) throw new Error(`downloaded ${file.suggestedFilename()}`);
    ok('the commercial manager finds the executed agreement in the CDE’s contracts area and downloads it');
    if (SHOTS) await c.page.locator('[data-cde-contracts]').screenshot({ path: join(SHOTS, 'walk-cde-contracts.png') });
  } catch (error) {
    bad('the CDE’s contracts area', error instanceof Error ? error.message.split('\n')[0] : error);
  }
  await c.context.close();
  // A designer reads the same CDE screen and is not shown the contracts area at all.
  const d = await asUser(seed.users.designer.id);
  await d.page.goto(`${base}/app/design`, { waitUntil: 'domcontentloaded' });
  try {
    await d.page.waitForSelector('h2:has-text("The common data environment")', { timeout: 40000 });
    await d.page.waitForTimeout(800);
    if (await d.page.locator('[data-cde-contracts]').count()) throw new Error('the contracts area is drawn for a designer');
    ok('a designer’s CDE screen has no contracts area');
  } catch (error) {
    bad('a designer does not see contracts', error instanceof Error ? error.message.split('\n')[0] : error);
  }
  await d.context.close();
  if (p2.errors.length || o.errors.length || c.errors.length || d.errors.length) bad('host page errors', [...o.errors, ...p2.errors, ...c.errors, ...d.errors].join(' | ')); else ok('no script errors on the host side');

  // Qualified signatures: a Scottish contract, each signatory signing the issued PDF with their own trust service.
  try {
    const { packageId: qualifiedPackage } = structure.createScopePackage(ctxOf(pm), { name: 'Walk ducts north', discipline: 'Civils', scopeOfWorks: 'x', inclusions: [], exclusions: [], acceptanceCriteria: [], estimatedValueMinor: 0, designResponsibility: 'CONTRACTOR' });
    packages.profilePackage(ctxOf(pm), qualifiedPackage, { code: 'WLQ', trade: 'Civils', ownerName: 'Priya', locations: ['North site'] });
    packages.draftScope(ctxOf(pm), qualifiedPackage, { basedOn: 0, units: [{ key: 'WLQ-DUCT', deliverable: 'Duct run north', location: 'North site / walk', workType: 'INSTALL', acceptanceCriteria: ['Mandrel'] }] });
    packages.issueScope(ctxOf(pm), qualifiedPackage);
    packages.assignScope(ctxOf(pm), { packageId: qualifiedPackage, scopeKey: 'WLQ-DUCT', role: 'EXECUTE', supplierId: civils, primaryName: 'Dan', from: new Date(Date.now() - 86400000).toISOString() });
    packages.transitionPackage(ctxOf(pm, v('ScopePackage', qualifiedPackage)), qualifiedPackage, 'review', {}, key());
    packages.transitionPackage(ctxOf(commercial, v('ScopePackage', qualifiedPackage)), qualifiedPackage, 'award', { supplierId: civils }, key());
    const q = agreements.draftAgreement(platform, ctxOf(pm), { supplierId: civils, packageIds: [qualifiedPackage], form: { name: 'SBCC Design and Build Sub-Contract', edition: '2018' }, jurisdiction: 'SCOTLAND', executionProfile: 'SIMPLE_CONTRACT', signatureLevel: 'QUALIFIED', scotsLaw: { writingRequired: false, selfProvingRequired: true, registrationIntended: false }, contractSumMinor: 80_000_00, vatBasis: 'Reverse charge', startOn: '2027-02-01', finishOn: '2027-07-30', sections: { CHANGES: { applicable: true, lines: ['Variations by instruction'] }, DELIVERY: { applicable: true, lines: ['Site rules v4'] } }, annexes: [{ title: 'Conditions', kind: 'CONDITIONS', evidenceHash: await held('q-conditions'), precedence: 1 }], hostSignatoryUserId: seed.users.owner.id, hostCapacity: 'Managing Director', supplierSignatoryIds: [appointed.signatoryId] }, key());
    agreements.reviewAgreement(ctxOf(pm, v('SubcontractAgreement', `${q.agreementId}-v1`)), q.agreementId, 1, 'submit', {}, key());
    // The host's main address was changed above and is unverified until confirmed: confirm it, as the company would.
    await verify({ kind: 'HOST', tenantId: seed.tenantId }, 'legal@meridian.example');
    const blocking = await agreements.issueFindings(platform, ctxOf(commercial), agreements.revisionOf(ctxOf(pm), q.agreementId, 1));
    if (blocking.length) throw new Error(`issue blocked: ${blocking.map((finding) => finding.code).join(', ')}`);
    await agreements.issueAgreement(platform, ctxOf(commercial, v('SubcontractAgreement', `${q.agreementId}-v1`)), q.agreementId, 1, key());
    const qRef = agreements.revisionOf(ctxOf(pm), q.agreementId, 1).reference;
    const dir = mkdtempSync(join(tmpdir(), 'agwalk-qes-'));
    /** In the panel: download the issued PDF, sign it with the person's own certificate, upload the .p7s. */
    const signInPanel = async (who, certificate, label) => {
      await who.page.waitForSelector('.modal-host [data-qes-file]', { timeout: 20000 });
      const [pdf] = await Promise.all([who.page.waitForEvent('download', { timeout: 20000 }), who.page.click('.modal-host [data-pdf]')]);
      const issued = readFileSync(await pdf.path());
      const p7s = join(dir, `${label}.p7s`);
      writeFileSync(p7s, qtsp.sign(issued, certificate));
      await who.page.setInputFiles('.modal-host [data-qes-file]', p7s);
      await who.page.waitForSelector('.modal-host >> text=Signed at', { timeout: 20000 });
    };
    const sq = await asUser(accepted.userId);
    await sq.page.goto(`${base}/app/mywork`, { waitUntil: 'domcontentloaded' });
    await sq.page.waitForSelector(`tr:has-text("${qRef}") [data-a-sign]`, { timeout: 30000 });
    // A certificate in somebody else's name is refused in the panel, and nothing is recorded.
    await sq.page.click(`tr:has-text("${qRef}") [data-a-sign]`);
    await sq.page.waitForSelector('.modal-host [data-qes-file]', { timeout: 20000 });
    const [firstPdf] = await Promise.all([sq.page.waitForEvent('download', { timeout: 20000 }), sq.page.click('.modal-host [data-pdf]')]);
    writeFileSync(join(dir, 'wrong.p7s'), qtsp.sign(readFileSync(await firstPdf.path()), qtsp.issue('Somebody Else')));
    await sq.page.setInputFiles('.modal-host [data-qes-file]', join(dir, 'wrong.p7s'));
    await sq.page.waitForSelector('.modal-host >> text=Not signed', { timeout: 20000 });
    if (agreements.revisionOf(ctxOf(pm), q.agreementId, 1).signatures.length !== 0) throw new Error('a refused signature was recorded');
    ok('a qualified signature by somebody else’s certificate is refused in the panel');
    // The browser logs the refusal it was shown (a 422); only that is expected.
    if (sq.errors.some((entry) => !/status of 422/.test(entry))) throw new Error(sq.errors.join(' | '));
    sq.errors.length = 0;
    await sq.page.click('.modal-host [data-close]');
    await sq.page.click(`tr:has-text("${qRef}") [data-a-sign]`);
    await signInPanel(sq, qtsp.issue('Dan Hale'), 'dan');
    ok('the supplier signatory signs the issued PDF with their own qualified certificate and uploads it');
    await sq.page.click('.modal-host [data-close]');
    if (sq.errors.length) throw new Error(sq.errors.join(' | '));
    await sq.context.close();
    const oq = await asUser(seed.users.owner.id);
    await oq.page.goto(`${base}/app/coordination`, { waitUntil: 'domcontentloaded' });
    await oq.page.waitForSelector(`tr:has-text("${qRef}") [data-ag="sign"]`, { timeout: 40000 });
    await oq.page.click(`tr:has-text("${qRef}") [data-ag="sign"]`);
    await signInPanel(oq, qtsp.issue(platform.user(seed.users.owner.id).name), 'owner');
    for (let i = 0; i < 40 && agreements.revisionOf(ctxOf(pm), q.agreementId, 1).status !== 'EXECUTED'; i++) await new Promise((r) => setTimeout(r, 250));
    const done = agreements.revisionOf(ctxOf(pm), q.agreementId, 1);
    if (done.status !== 'EXECUTED' || !done.final?.container || !done.signatures.every((entry) => entry.level === 'QUALIFIED')) throw new Error(`${done.status} ${JSON.stringify(done.final?.container)}`);
    await oq.page.click('.modal-host [data-close]');
    await oq.page.reload({ waitUntil: 'domcontentloaded' });
    await oq.page.waitForSelector(`tr:has-text("${qRef}") [data-ag="pdf-container"]`, { timeout: 30000 });
    const [asics] = await Promise.all([oq.page.waitForEvent('download', { timeout: 20000 }), oq.page.click(`tr:has-text("${qRef}") [data-ag="pdf-container"]`)]);
    if (!/\.asics$/.test(asics.suggestedFilename())) throw new Error(`downloaded ${asics.suggestedFilename()}`);
    ok('the host signs last; the Scottish agreement is executed and its signature container downloads');
    if (oq.errors.length) throw new Error(oq.errors.join(' | '));
    await oq.context.close();
  } catch (error) {
    bad('qualified signatures', error instanceof Error ? error.message.split('\n')[0] : error);
  }

  // Qualified signatures inside the PDF (PAdES): each signatory signs the PDF as the one before left it.
  try {
    const { packageId: padesPackage } = structure.createScopePackage(ctxOf(pm), { name: 'Walk ducts south', discipline: 'Civils', scopeOfWorks: 'x', inclusions: [], exclusions: [], acceptanceCriteria: [], estimatedValueMinor: 0, designResponsibility: 'CONTRACTOR' });
    packages.profilePackage(ctxOf(pm), padesPackage, { code: 'WLS', trade: 'Civils', ownerName: 'Priya', locations: ['South site'] });
    packages.draftScope(ctxOf(pm), padesPackage, { basedOn: 0, units: [{ key: 'WLS-DUCT', deliverable: 'Duct run south', location: 'South site / walk', workType: 'INSTALL', acceptanceCriteria: ['Mandrel'] }] });
    packages.issueScope(ctxOf(pm), padesPackage);
    packages.assignScope(ctxOf(pm), { packageId: padesPackage, scopeKey: 'WLS-DUCT', role: 'EXECUTE', supplierId: civils, primaryName: 'Dan', from: new Date(Date.now() - 86400000).toISOString() });
    packages.transitionPackage(ctxOf(pm, v('ScopePackage', padesPackage)), padesPackage, 'review', {}, key());
    packages.transitionPackage(ctxOf(commercial, v('ScopePackage', padesPackage)), padesPackage, 'award', { supplierId: civils }, key());
    const p = agreements.draftAgreement(platform, ctxOf(pm), { supplierId: civils, packageIds: [padesPackage], form: { name: 'SBCC Design and Build Sub-Contract', edition: '2018' }, jurisdiction: 'SCOTLAND', executionProfile: 'SIMPLE_CONTRACT', signatureLevel: 'QUALIFIED', scotsLaw: { writingRequired: false, selfProvingRequired: true, registrationIntended: false }, contractSumMinor: 60_000_00, vatBasis: 'Reverse charge', startOn: '2027-02-01', finishOn: '2027-07-30', sections: { CHANGES: { applicable: true, lines: ['Variations by instruction'] }, DELIVERY: { applicable: true, lines: ['Site rules v4'] } }, annexes: [{ title: 'Conditions', kind: 'CONDITIONS', evidenceHash: await held('p-conditions'), precedence: 1 }], hostSignatoryUserId: seed.users.owner.id, hostCapacity: 'Managing Director', supplierSignatoryIds: [appointed.signatoryId] }, key());
    agreements.reviewAgreement(ctxOf(pm, v('SubcontractAgreement', `${p.agreementId}-v1`)), p.agreementId, 1, 'submit', {}, key());
    await agreements.issueAgreement(platform, ctxOf(commercial, v('SubcontractAgreement', `${p.agreementId}-v1`)), p.agreementId, 1, key());
    const issuedRevision = agreements.revisionOf(ctxOf(pm), p.agreementId, 1);
    const pRef = issuedRevision.reference;
    const boxOf = (party) => issuedRevision.issued.fields.find((field) => field.slotId === issuedRevision.slots.find((slot) => slot.party === party).slotId);
    const dir = mkdtempSync(join(tmpdir(), 'agwalk-pades-'));
    /** In the panel: download the PDF to sign, sign inside it in the person's own field, upload the signed PDF. */
    const signInside = async (who, certificate, party, label) => {
      await who.page.waitForSelector('.modal-host [data-qes-file]', { timeout: 20000 });
      const [pdf] = await Promise.all([who.page.waitForEvent('download', { timeout: 20000 }), who.page.click('.modal-host [data-pdf]')]);
      const toSign = readFileSync(await pdf.path());
      const box = boxOf(party);
      const file = join(dir, `${label}.pdf`);
      writeFileSync(file, padesSign(toSign, (content) => qtsp.sign(content, certificate), { pageIndex: box.page, rect: `[${box.x + 4} ${box.y + 4} ${box.x + 200} ${box.y + 60}]` }));
      await who.page.setInputFiles('.modal-host [data-qes-file]', file);
      try {
        await who.page.waitForSelector('.modal-host >> text=Signed at', { timeout: 20000 });
      } catch {
        throw new Error(`the panel said: ${await who.page.locator('.modal-host [data-qes-status]').innerText()}`);
      }
      return toSign;
    };
    const sp = await asUser(accepted.userId);
    await sp.page.goto(`${base}/app/mywork`, { waitUntil: 'domcontentloaded' });
    await sp.page.waitForSelector(`tr:has-text("${pRef}") [data-a-sign]`, { timeout: 30000 });
    await sp.page.click(`tr:has-text("${pRef}") [data-a-sign]`);
    await signInside(sp, qtsp.issue('Dan Hale'), 'SUPPLIER', 'dan');
    const afterFirst = agreements.revisionOf(ctxOf(pm), p.agreementId, 1);
    if (afterFirst.signedPdf?.signatures !== 1 || !afterFirst.signatures[0]?.qualified?.embedded) throw new Error(`not recorded inside: ${JSON.stringify(afterFirst.signedPdf)}`);
    ok('the supplier signatory signs inside the issued PDF in their own field and uploads it');
    await sp.page.click('.modal-host [data-close]');
    if (sp.errors.length) throw new Error(sp.errors.join(' | '));
    await sp.context.close();
    const op = await asUser(seed.users.owner.id);
    await op.page.goto(`${base}/app/coordination`, { waitUntil: 'domcontentloaded' });
    await op.page.waitForSelector(`tr:has-text("${pRef}") [data-ag="sign"]`, { timeout: 40000 });
    await op.page.click(`tr:has-text("${pRef}") [data-ag="sign"]`);
    const downloaded = await signInside(op, qtsp.issue(platform.user(seed.users.owner.id).name), 'HOST', 'owner');
    const headNow = await platform.evidence.fetch(seed.tenantId, afterFirst.signedPdf.hash);
    if (!downloaded.equals(headNow.bytes)) throw new Error('the host was given the issued PDF, not the PDF as the supplier left it');
    for (let i = 0; i < 40 && agreements.revisionOf(ctxOf(pm), p.agreementId, 1).status !== 'EXECUTED'; i++) await new Promise((r) => setTimeout(r, 250));
    const done = agreements.revisionOf(ctxOf(pm), p.agreementId, 1);
    if (done.status !== 'EXECUTED' || done.final?.container?.contentType !== 'application/pdf') throw new Error(`${done.status} ${JSON.stringify(done.final?.container)}`);
    ok('the host downloads the PDF as the supplier left it, signs inside it, and the agreement is executed');
    await op.page.click('.modal-host [data-close]');
    await op.page.reload({ waitUntil: 'domcontentloaded' });
    await op.page.waitForSelector(`tr:has-text("${pRef}") [data-ag="validate"]`, { timeout: 30000 });
    await op.page.click(`tr:has-text("${pRef}") [data-ag="validate"]`);
    await op.page.waitForSelector('.modal-host >> text=Signatures on', { timeout: 20000 });
    const valid = await op.page.locator('.modal-host .badge', { hasText: /^Valid$/ }).count();
    if (valid !== 2) throw new Error(`the validation report shows ${valid} valid signatures`);
    await op.page.keyboard.press('Escape');
    ok('Validate signatures re-checks both from what was kept and shows each valid');
    const [signedPdf] = await Promise.all([op.page.waitForEvent('download', { timeout: 20000 }), op.page.click(`tr:has-text("${pRef}") [data-ag="pdf-container"]`)]);
    if (!/-signed\.pdf$/.test(signedPdf.suggestedFilename())) throw new Error(`downloaded ${signedPdf.suggestedFilename()}`);
    ok('the signed PDF, with both signatures inside it, downloads');
    if (op.errors.length) throw new Error(op.errors.join(' | '));
    await op.context.close();
  } catch (error) {
    bad('qualified signatures inside the PDF', error instanceof Error ? error.message.split('\n')[0] : error);
  }

  // A deed under English law, each company executing by a director whose signature a witness attests on screen.
  try {
    const { packageId: deedPackage } = structure.createScopePackage(ctxOf(pm), { name: 'Walk ducts east', discipline: 'Civils', scopeOfWorks: 'x', inclusions: [], exclusions: [], acceptanceCriteria: [], estimatedValueMinor: 0, designResponsibility: 'CONTRACTOR' });
    packages.profilePackage(ctxOf(pm), deedPackage, { code: 'WLD', trade: 'Civils', ownerName: 'Priya', locations: ['East site'] });
    packages.draftScope(ctxOf(pm), deedPackage, { basedOn: 0, units: [{ key: 'WLD-DUCT', deliverable: 'Duct run east', location: 'East site / walk', workType: 'INSTALL', acceptanceCriteria: ['Mandrel'] }] });
    packages.issueScope(ctxOf(pm), deedPackage);
    packages.assignScope(ctxOf(pm), { packageId: deedPackage, scopeKey: 'WLD-DUCT', role: 'EXECUTE', supplierId: civils, primaryName: 'Dan', from: new Date(Date.now() - 86400000).toISOString() });
    packages.transitionPackage(ctxOf(pm, v('ScopePackage', deedPackage)), deedPackage, 'review', {}, key());
    packages.transitionPackage(ctxOf(commercial, v('ScopePackage', deedPackage)), deedPackage, 'award', { supplierId: civils }, key());
    const d = agreements.draftAgreement(platform, ctxOf(pm), { supplierId: civils, packageIds: [deedPackage], form: { name: 'JCT DBSub/C', edition: '2016' }, jurisdiction: 'ENGLAND_AND_WALES', executionProfile: 'DEED', signatureLevel: 'QUALIFIED', contractSumMinor: 40_000_00, vatBasis: 'Reverse charge', startOn: '2027-02-01', finishOn: '2027-07-30', sections: { CHANGES: { applicable: true, lines: ['Variations by instruction'] }, DELIVERY: { applicable: true, lines: ['Site rules v4'] } }, annexes: [{ title: 'Conditions', kind: 'CONDITIONS', evidenceHash: await held('d-conditions'), precedence: 1 }], hostSignatoryUserId: seed.users.owner.id, hostCapacity: 'Managing Director', supplierSignatoryIds: [appointed.signatoryId] }, key());
    agreements.reviewAgreement(ctxOf(pm, v('SubcontractAgreement', `${d.agreementId}-v1`)), d.agreementId, 1, 'submit', {}, key());
    await agreements.issueAgreement(platform, ctxOf(commercial, v('SubcontractAgreement', `${d.agreementId}-v1`)), d.agreementId, 1, key());
    const dRef = agreements.revisionOf(ctxOf(pm), d.agreementId, 1).reference;
    const dir = mkdtempSync(join(tmpdir(), 'agwalk-deed-'));
    /** Sign the issued PDF with the person's own certificate, then the witness attests on the same screen. */
    const signAndWitness = async (who, certificate, label, witnessName) => {
      await who.page.waitForSelector('.modal-host [data-qes-file]', { timeout: 20000 });
      const [pdf] = await Promise.all([who.page.waitForEvent('download', { timeout: 20000 }), who.page.click('.modal-host [data-pdf]')]);
      const issued = readFileSync(await pdf.path());
      if (!issued.toString('latin1').includes('THIS AGREEMENT IS EXECUTED AS A DEED')) throw new Error('the issued PDF does not say it is a deed');
      writeFileSync(join(dir, `${label}.p7s`), qtsp.sign(issued, certificate));
      await who.page.setInputFiles('.modal-host [data-qes-file]', join(dir, `${label}.p7s`));
      await who.page.waitForSelector('.modal-host >> text=Your witness attests it now', { timeout: 20000 });
      await who.page.fill('.modal-host [data-w-name]', witnessName);
      await who.page.fill('.modal-host [data-w-address]', '4 Mill Lane, Stafford ST16 2AB');
      await who.page.fill('.modal-host [data-w-occupation]', 'Site engineer');
      const declared = await who.page.locator('.modal-host [data-w-text]').innerText();
      if (!declared.includes(`I, ${witnessName}, was physically present`)) throw new Error(`declaration reads: ${declared}`);
      await who.page.check('.modal-host [data-w-declare]');
      try {
        await who.page.waitForSelector('.modal-host >> text=Attested at', { timeout: 20000 });
      } catch {
        throw new Error(`the witness step said: ${await who.page.locator('.modal-host [data-w-status]').innerText()}`);
      }
    };
    const sd = await asUser(accepted.userId);
    await sd.page.goto(`${base}/app/mywork`, { waitUntil: 'domcontentloaded' });
    await sd.page.waitForSelector(`tr:has-text("${dRef}") [data-a-sign]`, { timeout: 30000 });
    await sd.page.click(`tr:has-text("${dRef}") [data-a-sign]`);
    await signAndWitness(sd, qtsp.issue('Dan Hale'), 'dan-deed', 'Sam Patel');
    const supplierWitness = agreements.revisionOf(ctxOf(pm), d.agreementId, 1).signatures[0]?.witness;
    if (supplierWitness?.name !== 'Sam Patel') throw new Error('the supplier’s witness was not recorded');
    ok('a deed: the supplier’s director signs, and the witness attests on the same screen');
    await sd.page.click('.modal-host [data-close]');
    if (sd.errors.length) throw new Error(sd.errors.join(' | '));
    await sd.context.close();
    const od = await asUser(seed.users.owner.id);
    await od.page.goto(`${base}/app/coordination`, { waitUntil: 'domcontentloaded' });
    await od.page.waitForSelector(`tr:has-text("${dRef}") [data-ag="sign"]`, { timeout: 40000 });
    await od.page.click(`tr:has-text("${dRef}") [data-ag="sign"]`);
    await signAndWitness(od, qtsp.issue(platform.user(seed.users.owner.id).name), 'owner-deed', 'Jo Reed');
    for (let i = 0; i < 40 && agreements.revisionOf(ctxOf(pm), d.agreementId, 1).status !== 'EXECUTED'; i++) await new Promise((r) => setTimeout(r, 250));
    const deed = agreements.revisionOf(ctxOf(pm), d.agreementId, 1);
    if (deed.status !== 'EXECUTED' || !deed.final?.deed) throw new Error(`${deed.status} ${JSON.stringify(deed.final?.deed)}`);
    ok('the host’s director signs with a witness; the deed is executed and recorded as delivered on execution');
    if (od.errors.length) throw new Error(od.errors.join(' | '));
    await od.context.close();
  } catch (error) {
    bad('a deed executed in the platform', error instanceof Error ? error.message.split('\n')[0] : error);
  }

  // Narrow viewport: the panel reflows.
  const m = await asUser(accepted.userId);
  await m.page.setViewportSize({ width: 360, height: 760 });
  await m.page.goto(`${base}/app/mywork`, { waitUntil: 'domcontentloaded' });
  await m.page.waitForSelector('text=Agreements to sign', { timeout: 30000 });
  const overflow = await m.page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
  if (overflow) bad('mobile reflow', 'horizontal scroll'); else ok('My Work with agreements reflows at 360px');
  if (SHOTS) await m.page.screenshot({ path: join(SHOTS, 'walk-mobile.png') });
  await m.context.close();
} catch (error) {
  bad('walk', error instanceof Error ? error.stack : error);
} finally {
  await browser.close();
  server.close();
  relay.close();
}
console.log(results.filter((r) => r.startsWith('FAILED')).length ? 'WALK FAILED' : 'WALK PASSED');
process.exit(results.some((r) => r.startsWith('FAILED')) ? 1 : 0);
