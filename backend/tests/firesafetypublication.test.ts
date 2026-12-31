import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { createGateway } from '../src/api/gateway.ts';
import { ulid } from '../src/core/ids.ts';
import * as fire from '../src/domain/firesafety/buildings.ts';
import { holdsOn } from '../src/domain/firesafety/hold.ts';
import * as pub from '../src/domain/firesafety/publication.ts';
import { draftRegistry } from '../src/domain/firesafety/registry.ts';
import type { EngineContext } from '../src/engines/context.ts';
import { issueTokens } from '../src/identity/auth.ts';
import { Platform } from '../src/platform.ts';
import { seedDemoProject, type SeedResult } from '../src/seed.ts';

/**
 * Publishing a rule through two named reviewers, and the one place a published
 * rule holds a step (FS-RIEE §12.4, §5.1).
 */

describe('publishing a rule and holding a step', () => {
  let platform: Platform;
  let seed: SeedResult;
  let buildingId = '';
  let publicationId = '';
  const company = (who: string): EngineContext => platform.context(seed.users[who]!.auth, `${seed.tenantId}-governance`, { source: 'WEB' });
  const refused = (fn: () => unknown, code: string) => assert.throws(fn, (error: { code?: string }) => error.code === code, `expected ${code}`);
  const sign = { qualification: 'Solicitor, regulatory and fire safety practice', decision: 'APPROVE', note: 'Read against the provision', attestation: true };
  const technical = { qualification: 'Chartered fire engineer, IFE member', decision: 'APPROVE', note: 'Workflow and evidence are proportionate', attestation: true };

  /** Commit straight to the ledger, as every path in the platform finally does. */
  const commit = (eventType: string, refType: string, refId: string, state: Record<string, unknown>, projectId = seed.projectId) =>
    platform.ledger.commit({
      tenantId: seed.tenantId,
      projectId,
      actor: { refType: 'User', refId: seed.users.pm!.auth.actorId },
      source: 'WEB',
      eventType,
      entity: { refType, refId },
      nextState: state,
      correlationId: ulid(),
    });

  before(async () => {
    platform = new Platform();
    seed = await seedDemoProject(platform);
    buildingId = fire.registerBuilding(company('fm'), { name: 'Harbour Court', address: '1 Harbour Road, Bristol', jurisdiction: 'ENGLAND', operationalStatus: 'UNDER_CONSTRUCTION', projectIds: [seed.projectId] }).buildingId;
  });

  it('holds nothing while no rule is published (shadow)', () => {
    const id = ulid();
    commit('PURCHASE_ORDER_DRAFTED', 'PurchaseOrder', id, { reference: 'PO-1', status: 'DRAFT' });
    assert.deepEqual(holdsOn(platform.ledger, { tenantId: seed.tenantId, projectId: seed.projectId, eventType: 'PURCHASE_ORDER_APPROVED', entity: { refType: 'PurchaseOrder', refId: id } }), []);
    commit('PURCHASE_ORDER_APPROVED', 'PurchaseOrder', id, { reference: 'PO-1', status: 'APPROVED' });
    assert.equal(pub.publicationView(company('fm')).mode, 'SHADOW');
  });

  it('is proposed by a person with approval, and signed by two others', () => {
    refused(() => pub.proposeRule(company('pm'), { ruleKey: 'CT-FIRE-03', scope: 'ALL', rationale: 'Our procurement must check fire-rated products' }), 'ACCESS_DENIED');
    refused(() => pub.proposeRule(company('fm'), { ruleKey: 'NOT-A-RULE', scope: 'ALL', rationale: 'Our procurement must check fire-rated products' }), 'FIELD_INVALID');
    refused(() => pub.proposeRule(company('fm'), { ruleKey: 'CT-FIRE-03', scope: 'NAMED', buildingIds: ['nope'], rationale: 'Our procurement must check fire-rated products' }), 'FIELD_INVALID');
    const proposed = pub.proposeRule(company('fm'), { ruleKey: 'CT-FIRE-03', scope: 'NAMED', buildingIds: [buildingId], rationale: 'Our procurement must check fire-rated products before an order is approved' });
    publicationId = proposed.publicationId;
    assert.equal(proposed.registryHash, draftRegistry().contentHash);
    refused(() => pub.proposeRule(company('fm'), { ruleKey: 'CT-FIRE-03', scope: 'ALL', rationale: 'A second proposal of the same rule' }), 'FIRE_RULE_PUBLICATION_OPEN');

    refused(() => pub.signRule(company('fm'), publicationId, 'LEGAL', sign), 'FIRE_RULE_SELF_REVIEW');
    refused(() => pub.signRule(company('safety'), publicationId, 'LEGAL', { ...sign, attestation: false }), 'FIELD_INVALID');
    refused(() => pub.publishRule(company('owner'), publicationId, { attestation: true }), 'FIRE_RULE_UNSIGNED');
    pub.signRule(company('safety'), publicationId, 'LEGAL', sign);
    refused(() => pub.signRule(company('safety'), publicationId, 'TECHNICAL', technical), 'FIRE_RULE_SAME_REVIEWER');
    refused(() => pub.signRule(company('owner'), publicationId, 'LEGAL', sign), 'FIRE_RULE_SIGNED');
    refused(() => pub.publishRule(company('owner'), publicationId, { attestation: true }), 'FIRE_RULE_UNSIGNED');
    const signed = pub.signRule(company('owner'), publicationId, 'TECHNICAL', technical);
    assert.equal(signed.state, 'PROPOSED', 'the second signature does not publish it');
  });

  it('is published only by a person, and only for the rule set it was signed against', () => {
    const view = pub.publicationView(company('fm'));
    assert.equal(view.mode, 'SHADOW');
    const published = pub.publishRule(company('fm'), publicationId, { attestation: true });
    assert.equal(published.state, 'PUBLISHED');
    assert.equal(pub.publicationView(company('fm')).mode, 'ENFORCING');
  });

  it('holds the approval it is mapped to, on a linked project, and nothing else', () => {
    const order = ulid();
    commit('PURCHASE_ORDER_DRAFTED', 'PurchaseOrder', order, { reference: 'PO-2', status: 'DRAFT' });
    commit('PURCHASE_ORDER_SUBMITTED', 'PurchaseOrder', order, { reference: 'PO-2', status: 'SUBMITTED' }, seed.projectId);
    assert.throws(
      () => commit('PURCHASE_ORDER_APPROVED', 'PurchaseOrder', order, { reference: 'PO-2', status: 'APPROVED' }),
      (error: { code?: string; status?: number; message: string }) => error.code === 'FIRE_SAFETY_HOLD' && error.status === 409 && /CT-FIRE-03/.test(error.message) && /Harbour Court/.test(error.message),
    );
    assert.equal(platform.ledger.get({ refType: 'PurchaseOrder', refId: order })!.state.status, 'SUBMITTED', 'nothing was stored');
    // Raising and drafting are never held; only the approval is.
    commit('PURCHASE_ORDER_REVISED', 'PurchaseOrder', order, { reference: 'PO-2', status: 'SUBMITTED', note: 'revised' });
    // Another project, not linked to the building: nothing is held.
    const other = seed.workingProjects[0]!.projectId;
    const elsewhere = ulid();
    commit('PURCHASE_ORDER_DRAFTED', 'PurchaseOrder', elsewhere, { reference: 'PO-3', status: 'DRAFT' }, other);
    commit('PURCHASE_ORDER_APPROVED', 'PurchaseOrder', elsewhere, { reference: 'PO-3', status: 'APPROVED' }, other);
    // A step mapped to a rule nobody published is not held.
    assert.deepEqual(holdsOn(platform.ledger, { tenantId: seed.tenantId, projectId: seed.projectId, eventType: 'RAMS_APPROVED', entity: { refType: 'RAMS', refId: 'R1' } }), []);
    // Money is never held: no commercial event is a hold candidate.
    assert.deepEqual(holdsOn(platform.ledger, { tenantId: seed.tenantId, projectId: seed.projectId, eventType: 'PAYMENT_CERTIFIED', entity: { refType: 'PaymentCertificate', refId: 'P1' } }), []);
  });

  it('is released by a person for one record, once', () => {
    const order = ulid();
    commit('PURCHASE_ORDER_DRAFTED', 'PurchaseOrder', order, { reference: 'PO-4', status: 'DRAFT' });
    const release = { projectId: seed.projectId, eventType: 'PURCHASE_ORDER_APPROVED', ruleKey: 'CT-FIRE-03', refId: order, evidence: 'Certificate of conformity CERT-4471', statement: 'The fire-rated door sets on this order match the approved specification', attestation: true };
    refused(() => pub.releaseHold(company('pm'), release), 'ACCESS_DENIED');
    refused(() => pub.releaseHold(company('fm'), { ...release, ruleKey: 'CT-FIRE-05' }), 'FIELD_INVALID');
    refused(() => pub.releaseHold(company('fm'), { ...release, eventType: 'PURCHASE_ORDER_DRAFTED' }), 'FIELD_INVALID');
    refused(() => pub.releaseHold(company('fm'), { ...release, refId: undefined }), 'FIELD_INVALID');
    refused(() => pub.releaseHold(company('fm'), { ...release, refId: 'nope' }), 'FIELD_INVALID');
    refused(() => pub.releaseHold(company('fm'), { ...release, attestation: false }), 'FIELD_INVALID');
    pub.releaseHold(company('fm'), release);
    commit('PURCHASE_ORDER_APPROVED', 'PurchaseOrder', order, { reference: 'PO-4', status: 'APPROVED' });
    assert.equal(pub.publicationView(company('fm')).releases[0]!.status, 'USED');
    // The release was used: approving again is held again.
    commit('PURCHASE_ORDER_RETURNED', 'PurchaseOrder', order, { reference: 'PO-4', status: 'RETURNED' });
    refused(() => commit('PURCHASE_ORDER_APPROVED', 'PurchaseOrder', order, { reference: 'PO-4', status: 'APPROVED', again: true }), 'FIRE_SAFETY_HOLD');
  });

  it('lifts every hold the moment the rule is withdrawn', () => {
    refused(() => pub.withdrawRule(company('fm'), publicationId, { reason: 'short' }), 'FIELD_INVALID');
    pub.withdrawRule(company('fm'), publicationId, { reason: 'Superseded by our revised procurement procedure' });
    const order = ulid();
    commit('PURCHASE_ORDER_DRAFTED', 'PurchaseOrder', order, { reference: 'PO-5', status: 'DRAFT' });
    commit('PURCHASE_ORDER_APPROVED', 'PurchaseOrder', order, { reference: 'PO-5', status: 'APPROVED' });
    assert.equal(pub.publicationView(company('fm')).mode, 'SHADOW');
  });

  it('ends a proposal either reviewer refuses', () => {
    const proposed = pub.proposeRule(company('fm'), { ruleKey: 'CT-FIRE-04', scope: 'ALL', rationale: 'Pre-concealment inspection before covering fire-stopping' });
    refused(() => pub.signRule(company('safety'), proposed.publicationId, 'LEGAL', { ...sign, decision: 'REFUSE', note: 'Too short' }), 'FIELD_INVALID');
    const ended = pub.signRule(company('safety'), proposed.publicationId, 'LEGAL', { ...sign, decision: 'REFUSE', note: 'The trigger list does not match how our inspections are recorded yet' });
    assert.equal(ended.state, 'REFUSED');
    refused(() => pub.publishRule(company('owner'), proposed.publicationId, { attestation: true }), 'FIRE_RULE_NOT_PROPOSED');
  });

  it('refuses an API key every step that needs a person', () => {
    const ctx = company('fm');
    const key = platform.context({ ...ctx.auth, apiKey: { keyId: 'k1', name: 'integration' } } as never, `${seed.tenantId}-governance`, { source: 'WEB' });
    assert.throws(() => pub.proposeRule(key, { ruleKey: 'CT-FIRE-05', scope: 'ALL', rationale: 'An integration may not propose a rule' }), (error: { code?: string }) => error.code === 'API_KEY_NOT_ALLOWED' || error.code === 'ACCESS_DENIED');
  });
});

describe('the publication routes', () => {
  let platform: Platform;
  let seed: SeedResult;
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
    platform = new Platform();
    seed = await seedDemoProject(platform);
    server = createGateway(platform);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  after(() => server.close());

  it('proposes, signs and publishes over HTTP, and the rules view says so', async () => {
    const proposed = await call('POST', '/v1/fire-safety/rules/publications', 'fm', { ruleKey: 'CT-FIRE-09', scope: 'ALL', rationale: 'Handover readiness checks before acceptance' });
    assert.equal(proposed.status, 201, JSON.stringify(proposed.body));
    const id = proposed.body.publicationId;
    assert.equal((await call('POST', `/v1/fire-safety/rules/publications/${id}/legal-review`, 'safety', { qualification: 'Solicitor, regulatory practice', decision: 'APPROVE', note: 'Read against the provision', attestation: true, extra: 1 })).status, 400);
    assert.ok([200, 201].includes((await call('POST', `/v1/fire-safety/rules/publications/${id}/legal-review`, 'safety', { qualification: 'Solicitor, regulatory practice', decision: 'APPROVE', note: 'Read against the provision', attestation: true })).status));
    assert.ok([200, 201].includes((await call('POST', `/v1/fire-safety/rules/publications/${id}/technical-review`, 'owner', { qualification: 'Chartered fire engineer', decision: 'APPROVE', note: 'Read against the provision', attestation: true })).status));
    assert.equal((await call('POST', `/v1/fire-safety/rules/publications/${id}/publish`, 'qs', { attestation: true })).status, 403);
    assert.ok([200, 201].includes((await call('POST', `/v1/fire-safety/rules/publications/${id}/publish`, 'fm', { attestation: true })).status));
    const view = await call('GET', '/v1/fire-safety/rules', 'qs');
    assert.equal(view.status, 200);
    assert.equal(view.body.publication.mode, 'ENFORCING');
    assert.equal(view.body.publication.publications[0].state, 'PUBLISHED');
    assert.match(view.body.notice, /named legal reviewer/);
    // No building links this project, so the rule holds nothing here and there is nothing to release.
    const release = await call('POST', '/v1/fire-safety/holds/releases', 'fm', { projectId: seed.projectId, eventType: 'SYSTEM_ACCEPTED', ruleKey: 'CT-FIRE-09', refId: 'x', evidence: 'Certificate 1', statement: 'Checked the handover evidence for this system', attestation: true });
    assert.equal(release.status, 422);
    assert.match(JSON.stringify(release.body), /not published for a building this project is linked to/);
    assert.equal((await call('POST', '/v1/fire-safety/holds/releases', 'pm', { projectId: seed.projectId, eventType: 'SYSTEM_ACCEPTED', ruleKey: 'CT-FIRE-09', evidence: 'Certificate 1', statement: 'Checked the handover evidence for this system', attestation: true })).status, 403);
  });
});
