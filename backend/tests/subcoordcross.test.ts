import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { before, describe, it } from 'node:test';
import * as structure from '../src/domain/structure.ts';
import * as board from '../src/domain/subcoord/board.ts';
import * as cross from '../src/domain/subcoord/crossproject.ts';
import * as faces from '../src/domain/subcoord/interfaces.ts';
import * as packages from '../src/domain/subcoord/packages.ts';
import type { EngineContext } from '../src/engines/context.ts';
import { Platform } from '../src/platform.ts';
import { seedDemoProject, type SeedResult } from '../src/seed.ts';

/**
 * An interface whose producer is on another of the company's projects — only
 * under a link proposed for the dependent project and approved, by somebody
 * else, for the producing one.
 */

let platform: Platform;
let seed: SeedResult;
let P1: string;
let P2: string;
let FIT: string;
let ENA: string;
const key = () => `x-${randomUUID()}`;
const on = (projectId: string, who: string): EngineContext => platform.context(seed.users[who]!.auth, projectId, { source: 'WEB' });
const gov = (who: string) => platform.context(seed.users[who]!.auth, `${seed.tenantId}-governance`, { source: 'WEB' });
const auth = (who: string) => seed.users[who]!.auth;
const iso = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
const refused = (fn: () => unknown, code: string) => assert.throws(fn, (error: { code?: string }) => error.code === code, `expected ${code}`);

function pkg(projectId: string, name: string, code: string, unit: string) {
  const ctx = on(projectId, 'pm');
  const { packageId } = structure.createScopePackage(ctx, { name, discipline: name, scopeOfWorks: name, inclusions: [], exclusions: [], acceptanceCriteria: [], estimatedValueMinor: 0, designResponsibility: 'CONTRACTOR' });
  packages.profilePackage(ctx, packageId, { code, trade: name, ownerName: 'Priya Shah (PM)' });
  packages.draftScope(ctx, packageId, { basedOn: 0, units: [{ key: unit, deliverable: `${name} works`, location: 'Site', workType: 'INSTALL', acceptanceCriteria: ['As specified'] }] });
  packages.issueScope(ctx, packageId);
  packages.assignScope(ctx, { packageId, scopeKey: unit, role: 'EXECUTE', supplierId: null, primaryName: 'Host gang', from: iso(-1) });
  return packageId;
}

const record = (projectId: string, reference: string, producer: { projectId?: string; packageId: string; scopeKey: string }, receiver: { packageId: string; scopeKey: string }) =>
  faces.recordInterface(on(projectId, 'pm'), { reference, title: 'Slab ready for fixings', producer, receiver, producerLead: 'Enabling lead', hostOwner: 'Priya Shah', criteria: ['Slab cured and signed off'], dueAt: iso(5) }, key());

before(async () => {
  platform = new Platform();
  seed = await seedDemoProject(platform);
  P1 = seed.workingProjects.find((entry) => entry.phase === 'CONSTRUCTION')!.projectId;
  P2 = seed.workingProjects.find((entry) => entry.projectId !== P1)!.projectId;
  platform.setModuleGrant({ moduleId: 'SUBCONTRACTOR_COORDINATION', tenantId: seed.tenantId, status: 'ACTIVE', reason: 'Cross-project test', decidedBy: seed.users.operator!.id });
  FIT = pkg(P1, 'Fit-out', 'FIT', 'FIT-FIX');
  ENA = pkg(P2, 'Enabling', 'ENA', 'ENA-SLAB');
});

describe('a producer on another project', () => {
  let link: cross.CrossProjectLink;
  it('is refused until a link from that project is approved — by somebody else, for the producing project', () => {
    refused(() => record(P1, 'IF-X1', { projectId: P2, packageId: ENA, scopeKey: 'ENA-SLAB' }, { packageId: FIT, scopeKey: 'FIT-FIX' }), 'CROSS_PROJECT_LINK_REQUIRED');
    assert.throws(() => cross.proposeLink(platform, auth('qs'), gov('qs'), { fromProjectId: P2, toProjectId: P1, reason: 'Fit-out waits on the enabling slab' }), (error: { status?: number }) => error.status === 403, 'a reader of work packages does not propose');
    link = cross.proposeLink(platform, auth('pm'), gov('pm'), { fromProjectId: P2, toProjectId: P1, reason: 'Fit-out waits on the enabling slab' });
    refused(() => cross.proposeLink(platform, auth('pm'), gov('pm'), { fromProjectId: P2, toProjectId: P1, reason: 'Fit-out waits on the enabling slab' }), 'LINK_EXISTS');
    refused(() => record(P1, 'IF-X1', { projectId: P2, packageId: ENA, scopeKey: 'ENA-SLAB' }, { packageId: FIT, scopeKey: 'FIT-FIX' }), 'CROSS_PROJECT_LINK_REQUIRED');
    refused(() => cross.decideLink(platform, auth('pm'), gov('pm'), link.id, { decision: 'APPROVE', note: 'Agreed' }), 'SAME_PERSON');
    assert.equal(cross.decideLink(platform, auth('owner'), gov('owner'), link.id, { decision: 'APPROVE', note: 'Enabling agrees to share its slab scope' }).status, 'ACTIVE');
  });

  it('is then recorded, gates the dependent release, and is seen from the producing project', () => {
    refused(() => record(P1, 'IF-X0', { projectId: P2, packageId: ENA, scopeKey: 'ENA-NOPE' }, { packageId: FIT, scopeKey: 'FIT-FIX' }), 'SCOPE_UNIT_UNKNOWN');
    record(P1, 'IF-X1', { projectId: P2, packageId: ENA, scopeKey: 'ENA-SLAB' }, { packageId: FIT, scopeKey: 'FIT-FIX' });
    const face = faces.interfaces(on(P1, 'pm')).find((entry) => entry.reference === 'IF-X1')!;
    assert.equal(face.producer.projectId, P2);
    const check = board.releaseCheck(on(P1, 'pm'), FIT, ['FIT-FIX']);
    assert.ok(check.findings.some((finding) => finding.code === 'GATE_NOT_RELEASED' && finding.message.includes('ENA')), 'named by the producing package’s code');
    assert.ok(board.packageRegister(on(P1, 'pm')).crossProject.producers.some((entry) => entry.code === 'ENA' && entry.keys.includes('ENA-SLAB')));
    const listed = board.packageRegister(on(P1, 'pm')).interfaces.find((entry) => entry.reference === 'IF-X1')!;
    assert.equal(listed.producerCode, 'ENA', 'named by its code on its own project, not by an id');
    assert.ok(listed.producerProject);
    const dependents = board.packageRegister(on(P2, 'pm')).crossProject.dependents;
    assert.deepEqual(dependents.map((entry) => [entry.reference, entry.producer, entry.receiver]), [['IF-X1', 'ENA ENA-SLAB', 'FIT FIT-FIX']]);
  });

  it('refuses a loop across the two projects', () => {
    const back = cross.proposeLink(platform, auth('pm'), gov('pm'), { fromProjectId: P1, toProjectId: P2, reason: 'Enabling waits on fit-out setting-out' });
    cross.decideLink(platform, auth('owner'), gov('owner'), back.id, { decision: 'APPROVE', note: 'Agreed for setting-out' });
    refused(() => record(P2, 'IF-BACK', { projectId: P1, packageId: FIT, scopeKey: 'FIT-FIX' }, { packageId: ENA, scopeKey: 'ENA-SLAB' }), 'DEPENDENCY_CYCLE');
  });

  it('raises an open interface when its link ends, and records no new one across it', () => {
    cross.revokeLink(platform, auth('owner'), gov('owner'), link.id, { reason: 'Enabling contract novated' });
    assert.ok(board.exceptionBoard(on(P1, 'pm')).exceptions.some((row) => row.rule === 'CROSS_PROJECT_LINK_ENDED' && row.subject === 'IF-X1'));
    refused(() => record(P1, 'IF-X2', { projectId: P2, packageId: ENA, scopeKey: 'ENA-SLAB' }, { packageId: FIT, scopeKey: 'FIT-FIX' }), 'CROSS_PROJECT_LINK_REQUIRED');
    const listed = cross.linksFor(platform, auth('pm'), gov('pm'));
    assert.equal(listed.find((entry) => entry.id === link.id)!.status, 'REVOKED');
  });
});
