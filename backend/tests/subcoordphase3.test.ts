import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import * as structure from '../src/domain/structure.ts';
import * as importer from '../src/domain/subcoord/importer.ts';
import * as packages from '../src/domain/subcoord/packages.ts';
import * as portfolio from '../src/domain/subcoord/portfolio.ts';
import type { EngineContext } from '../src/engines/context.ts';
import { readMetric } from '../src/group/reporting.ts';
import { Platform } from '../src/platform.ts';
import { seedDemoProject, type SeedResult } from '../src/seed.ts';

/**
 * Phase 3 of subcontractor coordination, as far as it is built: scope in bulk, staged
 * and committed by hash; who is working where, by week; the company-wide
 * position; and the two figures a company may share with its group.
 */

let platform: Platform;
let seed: SeedResult;
let project: string;
let civils: string;
let CIV: string;
const as = (who: string): EngineContext => platform.context(seed.users[who]!.auth, project, { source: 'WEB' });
const governance = (who: string): EngineContext => platform.context(seed.users[who]!.auth, `${seed.tenantId}-governance`, { source: 'WEB' });
const iso = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
const refused = (fn: () => unknown, code: string) => assert.throws(fn, (error: { code?: string }) => error.code === code, `expected ${code}`);

const HEADER = 'key,deliverable,location,workType,quantity,unit,criteria,cdeReference';

before(async () => {
  platform = new Platform();
  seed = await seedDemoProject(platform);
  project = seed.workingProjects.find((entry) => entry.phase === 'CONSTRUCTION')!.projectId;
  platform.setModuleGrant({ moduleId: 'SUBCONTRACTOR_COORDINATION', tenantId: seed.tenantId, status: 'ACTIVE', reason: 'Phase 3 test', decidedBy: seed.users.operator!.id });
  civils = String(platform.ledger.listByTenant(seed.tenantId, 'Supplier').find((record) => record.state.partyId === 'SUP-NORTHSTONE')!.refId);
  const { packageId } = structure.createScopePackage(as('pm'), { name: 'Civils', discipline: 'Civils', scopeOfWorks: 'Civils for the substation', inclusions: [], exclusions: [], acceptanceCriteria: [], estimatedValueMinor: 0, designResponsibility: 'CONTRACTOR' });
  CIV = packageId;
  packages.profilePackage(as('pm'), CIV, { code: 'CIV', trade: 'Civils', ownerName: 'Priya Shah (PM)' });
  packages.draftScope(as('pm'), CIV, { basedOn: 0, units: [{ key: 'CIV-DUCT', deliverable: 'HV duct route', location: 'Trench T1', workType: 'INSTALL', acceptanceCriteria: ['Mandrel proven'] }], exclusions: [{ text: 'Slab penetrations', resolvedBy: { kind: 'HOST' } }] });
  packages.issueScope(as('pm'), CIV);
});

describe('scope in bulk: staged, then committed by hash', () => {
  const good = [HEADER, 'CIV-DUCT,HV duct route,Trench T1,INSTALL,120,m,Mandrel proven;Draw rope left,', 'civ-pit,"Draw pit, type B",Trench T1,install,4,nr,Lid fitted,'].join('\n');

  it('refuses each bad row with its reason and commits nothing while any is refused', () => {
    const csv = [HEADER, 'CIV-PIT,Draw pit,Trench T1,INSTALL,4,nr,,', 'CIV-PIT,Draw pit again,Trench T1,INSTALL,4,nr,Lid fitted,', 'CIV-KERB,Kerb,Road,PAINT,,,Line and level,', 'CIV-BASE,Base,Yard,INSTALL,12.5,,Compacted,', 'civ-pit,The same key again,Trench T1,INSTALL,1,nr,Lid fitted,'].join('\n');
    const staged = importer.stageScopeImport(as('pm'), CIV, { csv, basedOn: 1, mode: 'MERGE' });
    assert.equal(staged.dryRun, true);
    assert.deepEqual(staged.refused.map((row) => row.row), [2, 4, 5, 6], 'no criteria; a work type that is not one; a quantity with no unit; a key already on row 3');
    assert.match(staged.refused[3]!.message, /also on row 3/);
    assert.equal(staged.accepted, 1);
    assert.equal(staged.committable, false);
    refused(() => importer.commitScopeImport(as('pm'), CIV, { csv, basedOn: 1, mode: 'MERGE', confirm: staged.hash }), 'IMPORT_HAS_REFUSED_ROWS');
    refused(() => importer.stageScopeImport(as('pm'), CIV, { csv: 'key,deliverable\nX,Y', basedOn: 1, mode: 'MERGE' }), 'IMPORT_COLUMNS');
    refused(() => importer.stageScopeImport(as('pm'), CIV, { csv: good, basedOn: 0, mode: 'MERGE' }), 'REVISION_STALE');
  });

  it('merges by key, shows what it adds and changes, and commits only the hash it showed', () => {
    const staged = importer.stageScopeImport(as('pm'), CIV, { csv: good, basedOn: 1, mode: 'MERGE' });
    assert.deepEqual(staged.refused, []);
    assert.deepEqual(staged.added, ['CIV-PIT'], 'keys are canonical, and a quoted comma stays in its field');
    assert.deepEqual(staged.changed, ['CIV-DUCT']);
    assert.deepEqual(staged.removed, []);
    assert.ok(staged.findings.some((finding) => finding.code === 'SCOPE_OWNER_MISSING' && finding.subject === 'CIV-PIT'), 'the draft’s findings, before anything is written');
    assert.equal(packages.revisionsOf(as('pm'), CIV).length, 1, 'staging writes nothing');
    refused(() => importer.commitScopeImport(as('pm'), CIV, { csv: good, basedOn: 1, mode: 'REPLACE', confirm: staged.hash }), 'IMPORT_CHANGED');
    const committed = importer.commitScopeImport(as('pm'), CIV, { csv: good, basedOn: 1, mode: 'MERGE', confirm: staged.hash });
    assert.equal(committed.revision, 2);
    const draft = packages.revisionsOf(as('pm'), CIV).at(-1)!;
    assert.equal(draft.status, 'DRAFT');
    assert.deepEqual(draft.units.map((unit) => unit.key), ['CIV-DUCT', 'CIV-PIT']);
    assert.deepEqual(draft.units[0]!.acceptanceCriteria, ['Mandrel proven', 'Draw rope left']);
    assert.equal(draft.units[1]!.deliverable, 'Draw pit, type B');
    assert.deepEqual(draft.exclusions, [{ text: 'Slab penetrations', resolvedBy: { kind: 'HOST' } }], 'what the file does not hold is carried');
    assert.equal(packages.issuedScope(as('pm'), CIV)!.revision, 1, 'issuing stays a separate, approved step');
    refused(() => importer.commitScopeImport(as('pm'), CIV, { csv: good, basedOn: 1, mode: 'MERGE', confirm: staged.hash }), 'IMPORT_CHANGED');
  });

  it('replaces the whole scope when asked, saying what it removes, and is refused to a reader', () => {
    const csv = [HEADER, 'CIV-PIT,Draw pit,Trench T1,INSTALL,4,nr,Lid fitted,'].join('\n');
    const staged = importer.stageScopeImport(as('pm'), CIV, { csv, basedOn: 1, mode: 'REPLACE' });
    assert.deepEqual(staged.removed, ['CIV-DUCT']);
    const pasted = csv.replace(/,/g, '\t');
    assert.equal(importer.stageScopeImport(as('pm'), CIV, { csv: pasted, basedOn: 1, mode: 'REPLACE' }).hash, staged.hash, 'cells pasted from a spreadsheet read the same as the file');
    assert.throws(() => importer.stageScopeImport(as('qs'), CIV, { csv, basedOn: 1, mode: 'REPLACE' }), (error: { status?: number }) => error.status === 403);
  });
});

describe('who is working where, and the company-wide position', () => {
  it('reports named leads by organisation and week, from the assignment windows', () => {
    packages.assignScope(as('pm'), { packageId: CIV, scopeKey: 'CIV-DUCT', role: 'EXECUTE', supplierId: civils, primaryName: 'Dan Hale', from: iso(-1) });
    const report = portfolio.resourceReport(as('pm'), { back: 2, ahead: 2 });
    assert.equal(report.weeks.length, 4);
    const northstone = report.organisations.find((row) => row.supplierId === civils)!;
    assert.match(northstone.organisation, /Northstone/);
    assert.deepEqual(northstone.weeks[2]!.namedLeads, ['Dan Hale'], 'this week');
    assert.equal(northstone.weeks[2]!.scopeUnits, 1);
    assert.deepEqual(northstone.weeks[0]!.namedLeads, [], 'two weeks ago, before the assignment');
  });

  it('rolls coordination up across the company’s projects, and is refused to a supplier', () => {
    const position = portfolio.coordinationPortfolio(platform, seed.users.pm!.auth, governance('pm'));
    const row = position.projects.find((entry) => entry.projectId === project)!;
    assert.ok(row.readable && 'coordinated' in row && row.coordinated);
    assert.equal(row.packages, 1);
    assert.equal(row.lifecycles.DRAFT, 1);
    assert.ok(position.projects.every((entry) => entry.readable || ('reason' in entry && entry.reason)), 'an unreadable project says why, and is not counted as zero');
    assert.equal(position.totals.packages, position.projects.reduce((sum, entry) => sum + ('packages' in entry ? (entry.packages ?? 0) : 0), 0));
    const supplier = platform.createUser({ tenantId: seed.tenantId, name: 'Supplier person', email: 'sp@northstone.example', roles: ['SUPPLIER'], partyId: 'SUP-NORTHSTONE' });
    const supplierAuth = platform.user(supplier.id);
    const ctx = platform.context({ actorId: supplierAuth.id, tenantId: supplierAuth.tenantId, partyId: supplierAuth.partyId, roles: supplierAuth.roles, mfaSatisfied: true } as never, `${seed.tenantId}-governance`, { source: 'WEB' });
    assert.throws(() => portfolio.coordinationPortfolio(platform, ctx.auth, ctx), (error: { status?: number }) => error.status === 403);
  });

  it('gives the group two counts a company may share, and nothing of their content', () => {
    const from = '2000-01-01T00:00:00.000Z';
    const to = '2100-01-01T00:00:00.000Z';
    assert.equal(readMetric(platform, seed.tenantId, 'coordination.packages_active', from, to).value, 0, 'the package is still in draft');
    assert.equal(readMetric(platform, seed.tenantId, 'coordination.supplier_seats', from, to).unit, 'count');
  });
});
