import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import * as bim from '../src/engines/bim.ts';
import type { EngineContext } from '../src/engines/context.ts';
import * as planning from '../src/engines/planning.ts';
import { programmeView } from '../src/domain/programme.ts';
import { Platform } from '../src/platform.ts';
import { seedDemoProject, type SeedResult } from '../src/seed.ts';

/**
 * 4D: the twin's site captures on the programme's timeline, and as at a date
 * what the programme expected of each activity against what the latest capture
 * by then saw.
 */

let platform: Platform;
let seed: SeedResult;
let project: string;
let duct: string;
let pull: string;
const as = (who: string): EngineContext => platform.context(seed.users[who]!.auth, project, { source: 'WEB' });
const day = (iso: string, days: number) => new Date(Date.parse(iso) + days * 86_400_000).toISOString().slice(0, 10);

before(async () => {
  platform = new Platform();
  seed = await seedDemoProject(platform);
  project = seed.workingProjects.find((entry) => entry.phase === 'CONSTRUCTION')!.projectId;
  platform.wallet(seed.tenantId).topUp(1_000_000, '4d test');
  const wp = planning.createWorkPackage(as('pm'), { wbsCode: 'SUB.4D', title: 'Substation', indicativeDurationDays: 30 }).workPackageId;
  [duct, pull] = planning.createTasks(as('pm'), [
    { activityCode: 'D100', name: 'Lay HV ducts', workPackageId: wp, durationDays: 10 },
    { activityCode: 'D200', name: 'Pull HV cable', workPackageId: wp, durationDays: 5 },
  ]) as [string, string];
  planning.linkTasks(as('pm'), [{ predecessorId: duct, successorId: pull, type: 'FS', lagDays: 0 } as never]);
});

describe('the twin over the programme', () => {
  it('places each capture on its activity and judges it as at a date', async () => {
    const twin = platform.context(seed.users.bim!.auth, project, { source: 'WEB' });
    await bim.updateTwinFromSite(twin, { observationHash: 'a'.repeat(64), source: 'DRONE', zone: 'Trench T1', linkedTaskIds: [duct], observedElements: [{ elementId: 'DUCT-1', expectedStatus: 'INSTALLED', observedStatus: 'INSTALLED' }] });
    await bim.updateTwinFromSite(twin, { observationHash: 'b'.repeat(64), source: 'MOBILE', zone: 'Trench T1', linkedTaskIds: [duct], observedElements: [{ elementId: 'DUCT-2', expectedStatus: 'INSTALLED', observedStatus: 'NOT_STARTED' }] });
    await bim.updateTwinFromSite(twin, { observationHash: 'c'.repeat(64), source: 'CCTV', zone: 'Yard', linkedTaskIds: ['NOT-ON-PROGRAMME'], observedElements: [{ elementId: 'X', expectedStatus: 'A', observedStatus: 'A' }] });

    const view = bim.fourD(as('pm'));
    const activity = (id: string) => view.activities.find((entry) => entry.id === id)!;
    assert.ok(activity(duct) && activity(pull), 'both activities are on the timeline');
    assert.deepEqual(activity(duct).captures.map((capture) => [capture.source, capture.deviationCount]), [['DRONE', 0], ['MOBILE', 1]]);
    assert.deepEqual(activity(duct).captures[1]!.deviatingElements, ['DUCT-2']);
    assert.equal(activity(duct).observed, 'DEVIATING', 'the latest capture decides');
    assert.equal(activity(pull).observed, 'NOT_OBSERVED');
    assert.deepEqual(view.unlinked.map((capture) => capture.zone), ['Yard'], 'a capture for no activity on the programme is listed, not dropped');

    // As at the day before the ducts start: nothing due, and no capture yet by then.
    const start = activity(duct).start;
    const before = bim.fourD(as('pm'), day(start, -1));
    assert.equal(before.activities.find((entry) => entry.id === duct)!.planned, 'NOT_STARTED');
    // As at after the cable pull: both due complete; the pull never looked at.
    const after = bim.fourD(as('pm'), day(activity(pull).finish, 1));
    assert.equal(after.activities.find((entry) => entry.id === pull)!.planned, 'COMPLETE');
    assert.ok(after.totals.dueUnobserved >= 1, 'due and never observed is counted');
    assert.equal(after.totals.captures, view.totals.captures);
    assert.equal(programmeView(as('pm')).activities.length, view.totals.activities, 'every activity the programme schedules');
  });

  it('refuses a date that is not one, and a role that reads neither the twin nor the programme', () => {
    assert.throws(() => bim.fourD(as('pm'), 'next tuesday'), (error: { code?: string }) => error.code === 'FIELD_INVALID');
    const supplier = platform.createUser({ tenantId: seed.tenantId, name: 'Supplier', email: 'sup-4d@x.example', roles: ['SUPPLIER'], partyId: 'SUP-NORTHSTONE' });
    assert.throws(() => bim.fourD(platform.context({ ...seed.users.pm!.auth, actorId: supplier.id, roles: ['SUPPLIER'] }, project, { source: 'WEB' })), (error: { status?: number }) => error.status === 403);
  });
});
