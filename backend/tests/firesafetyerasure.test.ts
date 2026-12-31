import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createGateway } from '../src/api/gateway.ts';
import * as fire from '../src/domain/firesafety/buildings.ts';
import * as evac from '../src/domain/firesafety/evacuation.ts';
import * as info from '../src/domain/firesafety/information.ts';
import { londonDate } from '../src/domain/firesafety/predicates.ts';
import { commit } from '../src/domain/firesafety/record.ts';
import type { EngineContext } from '../src/engines/context.ts';
import { issueTokens } from '../src/identity/auth.ts';
import * as vault from '../src/identity/keyvault.ts';
import { Platform } from '../src/platform.ts';
import { seedDemoProject, type SeedResult } from '../src/seed.ts';

/** What a resident's case says that must not survive its erasure. */
const PERSONAL = ['Flat 12', 'HR-4471', 'PCFRA-12', 'Assessor One', 'Needs one person to help down the stairs', 'Moved to a ground floor flat'];

describe('erasing a resident’s evacuation case', () => {
  let platform: Platform;
  let seed: SeedResult;
  let directory = '';
  let keyFile = '';
  let buildingId = '';
  let caseId = '';
  const company = (who: string): EngineContext => platform.context(seed.users[who]!.auth, `${seed.tenantId}-governance`, { source: 'WEB' });
  const refused = (fn: () => unknown, code: string) => assert.throws(fn, (error: { code?: string }) => error.code === code, `expected ${code}`);
  const today = londonDate();
  const caseText = () => JSON.stringify(platform.ledger.eventsForEntity({ refType: 'FireEvacuationCase', refId: caseId }));

  before(async () => {
    directory = mkdtempSync(join(tmpdir(), 'construx-keys-'));
    keyFile = join(directory, 'journal.jsonl.keys');
    vault.attachKeyFile(keyFile, { fsync: false });
    platform = new Platform();
    seed = await seedDemoProject(platform);
    buildingId = fire.registerBuilding(company('fm'), { name: 'Harbour Court', address: '1 Harbour Road, Bristol', jurisdiction: 'ENGLAND', operationalStatus: 'OCCUPIED' }).buildingId;
    const householdId = info.registerHousehold(company('fm'), buildingId, { flatReference: 'Flat 12', floor: '3' }).householdId;
    caseId = evac.openCase(company('safety'), buildingId, { householdId, residentReference: 'HR-4471', identifiedOn: today, identifiedHow: 'SELF_IDENTIFIED' }).caseId;
    evac.recordOffer(company('safety'), buildingId, caseId, { offeredOn: today, channel: 'LETTER' });
    evac.recordResponse(company('safety'), buildingId, caseId, { response: 'ACCEPTED', respondedOn: today, respondedBy: 'RESIDENT' });
    evac.recordAssessment(company('safety'), buildingId, caseId, { assessedOn: today, assessorName: 'Assessor One', assessorCompetence: 'PCFRA trained', reportReference: 'PCFRA-12' });
    evac.recordConsent(company('safety'), buildingId, caseId, { givenOn: today, givenBy: 'RESIDENT', fields: ['FLAT', 'ASSISTANCE'], assistance: 'Needs one person to help down the stairs', recipient: 'Avon Fire and Rescue Service' });
  });

  after(() => {
    vault.detachKeyFile();
    rmSync(directory, { recursive: true, force: true });
  });

  it('never writes a case to the record in the clear', () => {
    const text = caseText();
    for (const phrase of PERSONAL.slice(0, 5)) assert.ok(!text.includes(phrase), `${phrase} is not on the chain`);
    assert.ok(!text.includes('residentReference'), 'not even the field names');
    // …and the people allowed to read it still read it in full.
    const detail = evac.caseDetail(company('fm'), buildingId, caseId);
    assert.equal(detail.case.residentReference, 'HR-4471');
    assert.equal(detail.case.consents[0]!.assistance, 'Needs one person to help down the stairs');
    assert.equal(evac.listCases(company('safety'), buildingId).cases[0]!.flatReference, 'Flat 12');
  });

  it('keeps the key outside the chain, sealed, in a file of its own', () => {
    const file = readFileSync(keyFile, 'utf8');
    assert.ok(file.includes(caseId));
    const sealedKey = JSON.parse(file).keys[`FireEvacuationCase/${seed.tenantId}/${caseId}`];
    assert.ok(sealedKey.data && sealedKey.kid, 'sealed under the platform secret, not stored raw');
    assert.ok(!caseText().includes(sealedKey.data), 'the key is not on the chain');
  });

  it('refuses to erase an open case, without approval rights, or without the attestation', () => {
    const input = { basis: 'RESIDENT_REQUEST', reference: 'DSAR-2026-14', attestation: true };
    refused(() => evac.eraseCase(company('fm'), buildingId, caseId, input), 'FIRE_CASE_OPEN');
    evac.closeCase(company('fm'), buildingId, caseId, { closedOn: today, reason: 'MOVED_OUT', note: 'Moved to a ground floor flat' });
    refused(() => evac.eraseCase(company('pm'), buildingId, caseId, input), 'ACCESS_DENIED');
    refused(() => evac.eraseCase(company('qs'), buildingId, caseId, input), 'ACCESS_DENIED');
    refused(() => evac.eraseCase(company('fm'), buildingId, caseId, { ...input, attestation: false }), 'FIELD_INVALID');
    refused(() => evac.eraseCase(company('fm'), buildingId, caseId, { ...input, basis: 'BORED' }), 'FIELD_INVALID');
    assert.equal(evac.caseDetail(company('fm'), buildingId, caseId).case.residentReference, 'HR-4471', 'nothing was erased by a refusal');
  });

  it('erases a closed case: nothing it recorded can be read, and the chain still verifies', () => {
    const before = platform.ledger.eventsForEntity({ refType: 'FireEvacuationCase', refId: caseId }).length;
    const erasure = evac.eraseCase(company('fm'), buildingId, caseId, { basis: 'RESIDENT_REQUEST', reference: 'DSAR-2026-14', attestation: true });
    assert.equal(erasure.basis, 'RESIDENT_REQUEST');
    assert.equal(erasure.erasedBy, seed.users.fm!.auth.actorId);
    assert.equal(erasure.plaintextHistory, false);
    const history = platform.ledger.eventsForEntity({ refType: 'FireEvacuationCase', refId: caseId });
    assert.equal(history.length, before + 1, 'nothing was removed from the record; one event was added');
    assert.equal(history.at(-1)!.eventType, 'FIRE_EVACUATION_CASE_ERASED');

    // The key is gone from memory and from the file.
    assert.equal(vault.hasKey(`FireEvacuationCase/${seed.tenantId}/${caseId}`), false);
    assert.ok(!readFileSync(keyFile, 'utf8').includes(caseId));

    // The case is gone from every reader; what is kept says only that one existed.
    refused(() => evac.caseDetail(company('fm'), buildingId, caseId), 'FIRE_CASE_ERASED');
    const list = evac.listCases(company('fm'), buildingId);
    assert.equal(list.cases.length, 0);
    assert.deepEqual(list.erased, [{ caseId, closedOn: today, erasedAt: erasure.erasedAt, basis: 'RESIDENT_REQUEST', plaintextHistory: false }]);
    refused(() => evac.eraseCase(company('fm'), buildingId, caseId, { basis: 'RESIDENT_REQUEST', reference: 'DSAR-2026-14', attestation: true }), 'FIRE_CASE_ERASED');

    // Every earlier event is still on the chain, and still unreadable.
    const text = caseText();
    for (const phrase of PERSONAL) assert.ok(!text.includes(phrase), `${phrase} is not readable`);

    // The whole chain replays and verifies on a fresh platform.
    const rebuilt = new Platform();
    const { restored } = rebuilt.ledger.restore(platform.ledger.events());
    assert.equal(restored, platform.ledger.events().length);
  });

  it('stays erased after a restart from the journal and the key file', () => {
    // A key left behind by a stop between the erasure and the key's destruction is destroyed at boot.
    const household = info.registerHousehold(company('fm'), buildingId, { flatReference: 'Flat 14', floor: '4' }).householdId;
    const second = evac.openCase(company('safety'), buildingId, { householdId: household, residentReference: 'HR-5000', identifiedOn: today, identifiedHow: 'STAFF' }).caseId;
    evac.closeCase(company('fm'), buildingId, second, { closedOn: today, reason: 'NO_LONGER_RELEVANT', note: 'Recovered fully' });
    const key = `FireEvacuationCase/${seed.tenantId}/${second}`;
    const keysBefore = readFileSync(keyFile, 'utf8');
    evac.eraseCase(company('fm'), buildingId, second, { basis: 'RETENTION_ENDED', reference: 'RET-1', attestation: true });
    // Simulate the stop: the key file as it was before the key was destroyed.
    writeFileSync(keyFile, keysBefore);

    vault.detachKeyFile();
    assert.equal(vault.attachKeyFile(keyFile, { fsync: false }).keys, 1, 'the surviving key is read back');
    assert.equal(vault.hasKey(key), true);
    const rebuilt = new Platform();
    rebuilt.ledger.restore(platform.ledger.events());
    assert.equal(evac.finishErasures(rebuilt.ledger), 1);
    assert.equal(vault.hasKey(key), false);
    assert.ok(!readFileSync(keyFile, 'utf8').includes(second));
    assert.equal(evac.finishErasures(rebuilt.ledger), 0, 'nothing left to finish');
    assert.equal(rebuilt.ledger.entitiesOfType('FireEvacuationCase').filter((r) => (r.state as { erasure?: unknown }).erasure).length, 2, 'both erasures replayed');
  });

  it('reads cases written before cases were sealed, seals them on the next write, and says their history is in the clear', () => {
    const household = info.registerHousehold(company('fm'), buildingId, { flatReference: 'Flat 20', floor: '5' }).householdId;
    const opened = evac.openCase(company('safety'), buildingId, { householdId: household, residentReference: 'HR-6000', identifiedOn: today, identifiedHow: 'STAFF' });
    // A case as the build before this one wrote it: the whole record, unsealed.
    const legacyId = 'LEGACY-CASE-1';
    commit(company('safety'), { eventType: 'FIRE_EVACUATION_CASE_OPENED', refType: 'FireEvacuationCase', refId: legacyId, state: { ...opened, caseId: legacyId, residentReference: 'HR-LEGACY' } });
    assert.equal(evac.caseDetail(company('fm'), buildingId, legacyId).case.residentReference, 'HR-LEGACY');
    evac.closeCase(company('fm'), buildingId, legacyId, { closedOn: today, reason: 'OTHER', note: 'Duplicate of another case' });
    const latest = platform.ledger.get({ refType: 'FireEvacuationCase', refId: legacyId })!.state as Record<string, unknown>;
    assert.ok(latest.sealed && !('residentReference' in latest), 'sealed from the next write');
    const erasure = evac.eraseCase(company('fm'), buildingId, legacyId, { basis: 'RECORDED_IN_ERROR', reference: 'ERR-1', attestation: true });
    assert.equal(erasure.plaintextHistory, true, 'the erasure says the earlier events still hold it in the clear');
  });

  describe('over HTTP', () => {
    let server: Server;
    let url = '';
    const token = (who: string) => {
      const auth = seed.users[who]!.auth;
      return issueTokens({ actorId: auth.actorId, tenantId: auth.tenantId, partyId: auth.partyId, roles: auth.roles, mfaSatisfied: true }).accessToken;
    };
    async function call(method: string, path: string, who: string, payload?: unknown) {
      const response = await fetch(`${url}${path}`, {
        method,
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token(who)}` },
        body: payload === undefined ? undefined : JSON.stringify(payload),
      });
      return { status: response.status, body: (await response.json()) as Record<string, any> };
    }

    before(async () => {
      server = createGateway(platform);
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    });
    after(() => server.close());

    it('erases through the route, to the area’s approvers only, and answers an erased case with 409', async () => {
      const h = await call('POST', `/v1/fire-safety/buildings/${buildingId}/households`, 'fm', { flatReference: 'Flat 30' });
      const opened = await call('POST', `/v1/fire-safety/buildings/${buildingId}/evacuation-cases`, 'safety', { householdId: h.body.householdId, residentReference: 'QH-30', identifiedOn: today, identifiedHow: 'STAFF' });
      const path = `/v1/fire-safety/buildings/${buildingId}/evacuation-cases/${opened.body.caseId}`;
      const input = { basis: 'RESIDENT_REQUEST', reference: 'DSAR-9', attestation: true };
      assert.equal((await call('POST', `${path}/erase`, 'fm', input)).status, 409, 'open');
      await call('POST', `${path}/close`, 'fm', { closedOn: today, reason: 'MOVED_OUT', note: 'Moved away' });
      assert.equal((await call('POST', `${path}/erase`, 'pm', input)).status, 403);
      assert.equal((await call('POST', `${path}/erase`, 'fm', { ...input, name: 'A Resident' })).status, 400, 'no field for a name');
      const erased = await call('POST', `${path}/erase`, 'fm', input);
      assert.ok(erased.status === 200 || erased.status === 201, JSON.stringify(erased.body));
      const detail = await call('GET', path, 'fm');
      assert.equal(detail.status, 409);
      assert.equal(detail.body.title, 'FIRE_CASE_ERASED');
      const list = await call('GET', `/v1/fire-safety/buildings/${buildingId}/evacuation-cases`, 'fm');
      assert.ok(list.body.erased.some((e: { caseId: string }) => e.caseId === opened.body.caseId));
    });
  });
});
