import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { FIRE_KEYWORDS, GATES, REVIEWED_NO_IMPACT, TOUCHPOINTS, actionRegistry, classifyEvent } from '../src/domain/firesafety/actions.ts';
import { renderInventory } from '../src/domain/firesafety/inventory.ts';
import { draftRegistry } from '../src/domain/firesafety/registry.ts';
import { EVENT_TYPES } from '../src/goldenthread/eventTypes.ts';

/**
 * The integration inventory stays complete and true.
 *
 * FS-RIEE C02: "new command without registry — CI fails". Every mutation in
 * CONSTRUX is a ledger commit carrying a catalogued event type, so this is the
 * place a new mutation path is caught: an event type nobody classified fails
 * here, and so does an inventory document that no longer matches the code.
 */

describe('the action registry', () => {
  it('classifies every event type in the catalogue, with a gate and a reason', () => {
    const all = actionRegistry();
    assert.equal(all.length, EVENT_TYPES.length);
    for (const item of all) {
      assert.ok((GATES as readonly string[]).includes(item.gate), item.code);
      assert.ok(item.reason.length > 10, `${item.code} has a reason`);
    }
  });

  it('leaves no entity whose name suggests a fire bearing to a group default', () => {
    const unreviewed = [...new Set(EVENT_TYPES.filter((d) => FIRE_KEYWORDS.test(d.entity)).map((d) => d.entity))].filter(
      (entity) => !TOUCHPOINTS[entity] && !REVIEWED_NO_IMPACT[entity] && !entity.startsWith('Fire'),
    );
    assert.deepEqual(unreviewed, [], 'classify each as a touchpoint or give it a reviewed reason in actions.ts');
  });

  it('maps every touchpoint to an entity that exists and to draft rules that exist', () => {
    const entities = new Set(EVENT_TYPES.map((d) => d.entity));
    const keys = new Set(draftRegistry().rules.map((rule) => rule.key));
    for (const [entity, touchpoint] of Object.entries(TOUCHPOINTS)) {
      assert.ok(entities.has(entity), `${entity} is in the catalogue`);
      for (const rule of touchpoint.rules) assert.ok(keys.has(rule), `${entity} → ${rule} is a rule in the registry`);
    }
    for (const entity of Object.keys(REVIEWED_NO_IMPACT)) assert.ok(entities.has(entity), `${entity} is in the catalogue`);
  });

  it('never makes a report, incident, defect or remedial record holdable, and never holds a payment', () => {
    const code = (c: string) => classifyEvent(EVENT_TYPES.find((d) => d.code === c)!);
    for (const c of ['INCIDENT_RECORDED', 'INCIDENT_RIDDOR_REPORTED', 'DEFECT_RAISED', 'NCR_RAISED', 'SNAG_RAISED', 'WORK_ORDER_RAISED', 'SERVICE_EVENT_RAISED', 'COMMISSIONING_EXCEPTION_RAISED', 'RFI_RAISED', 'GOLDEN_THREAD_TRANSFERRED']) {
      assert.equal(code(c).gate, 'NEVER_BLOCKED', c);
    }
    // Raising is a record; closing without a verified repair is what a rule may hold.
    for (const c of ['NCR_CLOSED', 'SNAG_CLOSED', 'DEFECT_CLOSED', 'WORK_ORDER_CLOSED', 'SERVICE_EVENT_CLOSED', 'EXCEPTION_CLOSED']) assert.equal(code(c).gate, 'HOLD_CANDIDATE', c);
    for (const c of ['DESIGN_CHANGE_APPROVED', 'PURCHASE_ORDER_ISSUED', 'HOLD_POINT_RELEASED', 'SYSTEM_COMMISSIONING_ACCEPTED', 'HANDOVER_ACCEPTED', 'MATERIAL_ACCEPTED']) {
      assert.equal(code(c).gate, 'HOLD_CANDIDATE', c);
    }
    const commercial = actionRegistry().filter((item) => item.group === 'COMMERCIAL');
    assert.ok(commercial.length > 100);
    assert.ok(commercial.every((item) => item.gate === 'ALLOW'), 'no fire safety hold on money (C12)');
  });
});

describe('the inventory document', () => {
  it('is exactly what the code renders — regenerate with `node backend/src/cli/fireinventory.ts`', () => {
    const onDisk = readFileSync(new URL('../../docs/fire-safety/integration-inventory.md', import.meta.url), 'utf8');
    assert.equal(onDisk, renderInventory());
  });
});
