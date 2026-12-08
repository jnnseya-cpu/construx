import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { before, describe, it } from 'node:test';
import * as structure from '../src/domain/structure.ts';
import { locationRelation, rangeOf, similarity } from '../src/domain/subcoord/overlap.ts';
import * as packages from '../src/domain/subcoord/packages.ts';
import type { EngineContext } from '../src/engines/context.ts';
import { Platform } from '../src/platform.ts';
import { seedDemoProject, type SeedResult } from '../src/seed.ts';

/**
 * The overlaps a key comparison cannot see — a partial range, a zone inside an
 * area, the same deliverable under another key — raised for review as soft
 * findings, and passed only with a written disposition.
 */

let platform: Platform;
let seed: SeedResult;
let project: string;
const as = (who: string, version?: number): EngineContext => platform.context(seed.users[who]!.auth, project, { source: 'WEB', ...(version === undefined ? {} : { expectedVersion: version }) });
const v = (id: string) => platform.ledger.get({ refType: 'ScopePackage', refId: id })!.version;

function pkg(name: string, code: string, units: Array<{ key: string; deliverable: string; location: string; workType?: 'INSTALL' | 'SUPPLY' | 'TEST' }>) {
  const { packageId } = structure.createScopePackage(as('pm'), { name, discipline: name, scopeOfWorks: name, inclusions: [], exclusions: [], acceptanceCriteria: [], estimatedValueMinor: 0, designResponsibility: 'CONTRACTOR' });
  packages.profilePackage(as('pm'), packageId, { code, trade: name, ownerName: 'Priya Shah (PM)' });
  packages.draftScope(as('pm'), packageId, { basedOn: 0, units: units.map((unit) => ({ ...unit, workType: unit.workType ?? 'INSTALL', acceptanceCriteria: ['As specified'] })) });
  packages.issueScope(as('pm'), packageId);
  return packageId;
}

before(async () => {
  platform = new Platform();
  seed = await seedDemoProject(platform);
  project = seed.workingProjects.find((entry) => entry.phase === 'CONSTRUCTION')!.projectId;
  platform.setModuleGrant({ moduleId: 'SUBCONTRACTOR_COORDINATION', tenantId: seed.tenantId, status: 'ACTIVE', reason: 'Overlap test', decidedBy: seed.users.operator!.id });
});

describe('reading locations and deliverables', () => {
  it('reads chainage and kilometre ranges, nested areas and shared words', () => {
    assert.deepEqual(rangeOf('Trunk main Ch 100-250'), { base: 'trunk main', from: 100, to: 250 });
    assert.deepEqual(rangeOf('Trunk main chainage 0+200 to 0+300'), { base: 'trunk main', from: 200, to: 300 });
    assert.equal(rangeOf('Road A km 1.2–1.5')!.from, 1200);
    assert.equal(locationRelation('Trunk main Ch 100-250', 'Trunk main ch 200 - 300'), 'RANGE_OVERLAP');
    assert.equal(locationRelation('Trunk main Ch 100-250', 'Trunk main Ch 250-300'), 'APART', 'ranges that meet do not overlap');
    assert.equal(locationRelation('Trunk main Ch 100-250', 'Sewer Ch 100-250'), 'APART', 'another run, the same numbers');
    assert.equal(locationRelation('Substation A / Trench T1', 'Substation A'), 'NESTED');
    assert.equal(locationRelation('Substation A', 'substation a'), 'SAME');
    assert.equal(locationRelation('Substation A', 'Substation B'), 'APART');
    const alike = similarity('Fire stopping to service penetrations', 'Fire-stopping of all service penetrations');
    assert.ok(alike.score >= 0.6 && alike.shared.includes('penetration'));
    assert.ok(similarity('HV cable pull', 'Fire stopping').score < 0.2);
  });
});

describe('findings for review', () => {
  let MEP: string;
  it('raises a partial range overlap and a look-alike deliverable as soft findings, and leaves an ordinary shared room alone', () => {
    pkg('Pipelaying', 'PIPE', [
      { key: 'PIPE-LAY-1', deliverable: 'Lay DN600 main', location: 'Trunk main Ch 100-250' },
      { key: 'PIPE-FIRE', deliverable: 'Fire stopping to service penetrations', location: 'Plant room' },
      { key: 'PIPE-PAINT', deliverable: 'Paint pipework', location: 'Plant room' },
    ]);
    MEP = pkg('Mechanical', 'MEPX', [
      { key: 'MEP-LAY-2', deliverable: 'Lay DN600 main extension', location: 'Trunk main Ch 200-300' },
      { key: 'MEP-FS', deliverable: 'Fire-stopping of all service penetrations', location: 'Plant room / north wall' },
      { key: 'MEP-DUCT', deliverable: 'Install ductwork', location: 'Plant room' },
    ]);
    const findings = packages.reviewFindings(as('pm'), MEP);
    const soft = findings.filter((finding) => finding.severity === 'SOFT' && (finding.code === 'SCOPE_PARTIAL_OVERLAP' || finding.code === 'SCOPE_SIMILAR'));
    assert.deepEqual(soft.map((finding) => `${finding.code} ${finding.subject}`).sort(), ['SCOPE_PARTIAL_OVERLAP MEP-LAY-2', 'SCOPE_SIMILAR MEP-FS']);
    assert.match(soft.find((finding) => finding.code === 'SCOPE_SIMILAR')!.message, /PIPE PIPE-FIRE/);
  });

  it('puts the package up for review only with a disposition for each', () => {
    packages.assignScope(as('pm'), { packageId: MEP, scopeKey: 'MEP-LAY-2', role: 'EXECUTE', supplierId: null, primaryName: 'Host gang', from: new Date(Date.now() - 86_400_000).toISOString() });
    for (const key of ['MEP-FS', 'MEP-DUCT']) packages.assignScope(as('pm'), { packageId: MEP, scopeKey: key, role: 'EXECUTE', supplierId: null, primaryName: 'Host gang', from: new Date(Date.now() - 86_400_000).toISOString() });
    assert.throws(() => packages.transitionPackage(as('pm', v(MEP)), MEP, 'review', {}, `k-${randomUUID()}`), (error: { code?: string; fieldErrors?: Array<{ message: string }> }) => error.code === 'DISPOSITION_REQUIRED' && error.fieldErrors!.length === 2);
    const moved = packages.transitionPackage(as('pm', v(MEP)), MEP, 'review', {
      dispositions: [
        { code: 'SCOPE_PARTIAL_OVERLAP', subject: 'MEP-LAY-2', reason: 'Ch 200–250 is the tie-in; PIPE lays to the flange, MEP connects beyond it' },
        { code: 'SCOPE_SIMILAR', subject: 'MEP-FS', reason: 'PIPE does its own penetrations; MEP the north wall only' },
      ],
    }, `k-${randomUUID()}`);
    assert.equal(moved.lifecycle, 'REVIEW');
  });

  it('shows them in a draft’s findings', () => {
    const draft = packages.draftScope(as('pm'), MEP, { basedOn: 1, units: [{ key: 'MEP-FS', deliverable: 'Fire stopping of service penetrations', location: 'Plant room', workType: 'INSTALL', acceptanceCriteria: ['Certified'] }] });
    assert.ok(draft.findings.some((finding) => finding.code === 'SCOPE_SIMILAR' && finding.severity === 'SOFT'));
  });
});
