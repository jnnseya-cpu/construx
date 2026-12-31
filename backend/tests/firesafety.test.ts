import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import type { Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { createGateway } from '../src/api/gateway.ts';
import { evaluateRules } from '../src/domain/firesafety/applicability.ts';
import * as fire from '../src/domain/firesafety/buildings.ts';
import {
  and,
  checkFacts,
  classify,
  FactError,
  londonDate,
  not,
  operationalState,
  or,
  reportCondition,
  values,
  type BuildingFacts,
} from '../src/domain/firesafety/predicates.ts';
import { checkRule, draftRegistry, parseRegistry, DRAFT_STATUS } from '../src/domain/firesafety/registry.ts';
import type { EngineContext } from '../src/engines/context.ts';
import { issueTokens } from '../src/identity/auth.ts';
import { Platform } from '../src/platform.ts';
import { authOf, seedDemoProject, type SeedResult } from '../src/seed.ts';

/**
 * The fire safety register: the statutory predicates on verified facts, the
 * draft rule set read as data, what each rule would mean for a building, and
 * the register of buildings, profile revisions and dutyholders.
 *
 * The classification fixtures are the reference pack's, byte for byte
 * (`fixtures/fire-classification-fixtures.json`), and every one must pass.
 * The acceptance IDs in the test names (A01–A14, R09–R12) are FS-RIEE §14's.
 */

type Fixture = { id: string; as_of: string; facts: Record<string, unknown>; expected: Record<string, string> };

const FIXTURES = JSON.parse(readFileSync(new URL('./fixtures/fire-classification-fixtures.json', import.meta.url), 'utf8')) as Fixture[];

/** The pack writes facts in snake case; the platform's API is camel case. Same facts, same nulls. */
function fromPack(facts: Record<string, unknown>): BuildingFacts {
  return checkFacts({
    jurisdiction: facts.jurisdiction === 'UNKNOWN' ? null : facts.jurisdiction,
    domesticPremisesCount: facts.domestic_premises_count,
    topStoreyHeightMm: facts.top_storey_height_mm,
    qualifyingStoreys: facts.qualifying_storeys,
    sharedEvacuationCommonParts: facts.shared_evacuation_common_parts,
    excluded2022: facts.excluded2022,
    excluded2025: facts.excluded2025,
    evacuationStrategy: facts.evacuation_strategy === 'UNKNOWN' ? null : facts.evacuation_strategy,
    fsoApplicable: facts.fso_applicable,
  });
}

const ENGLAND_HIGH_RISE: BuildingFacts = {
  jurisdiction: 'ENGLAND',
  domesticPremisesCount: 80,
  topStoreyHeightMm: 21_000,
  qualifyingStoreys: 8,
  sharedEvacuationCommonParts: true,
  excluded2022: false,
  excluded2025: false,
  evacuationStrategy: 'STAY_PUT',
  fsoApplicable: true,
};

describe('three-valued logic', () => {
  it('is Kleene’s: NO dominates AND, YES dominates OR, UNKNOWN otherwise propagates', () => {
    assert.equal(and('NO', 'UNKNOWN'), 'NO');
    assert.equal(and('YES', 'UNKNOWN'), 'UNKNOWN');
    assert.equal(and('YES', 'YES'), 'YES');
    assert.equal(or('YES', 'UNKNOWN'), 'YES');
    assert.equal(or('NO', 'UNKNOWN'), 'UNKNOWN');
    assert.equal(or('NO', 'NO'), 'NO');
    assert.equal(not('UNKNOWN'), 'UNKNOWN');
    assert.equal(not('YES'), 'NO');
  });
});

describe('the statutory predicates', () => {
  it(`classify every one of the reference pack’s ${FIXTURES.length} fixtures exactly`, () => {
    assert.equal(FIXTURES.length, 28, 'the pack ships twenty-eight fixtures');
    for (const fixture of FIXTURES) {
      assert.deepEqual(values(classify(fromPack(fixture.facts), fixture.as_of)), fixture.expected, fixture.id);
    }
  });

  it('never read an unverified fact as no: a building with only its jurisdiction known is UNKNOWN throughout', () => {
    const result = values(classify(checkFacts({ jurisdiction: 'ENGLAND' }), '2026-12-30'));
    assert.ok(Object.values(result).every((value) => value === 'UNKNOWN'), JSON.stringify(result));
  });

  it('A03: 11,000 mm is not over 11 m and 11,001 mm is — the threshold is strict and never rounded', () => {
    const at = classify({ ...ENGLAND_HIGH_RISE, topStoreyHeightMm: 11_000, qualifyingStoreys: 4 }, '2026-12-30');
    const over = classify({ ...ENGLAND_HIGH_RISE, topStoreyHeightMm: 11_001, qualifyingStoreys: 4 }, '2026-12-30');
    assert.equal(at.predicates.DOOR_CHECKS.value, 'NO');
    assert.equal(over.predicates.DOOR_CHECKS.value, 'YES');
  });

  it('A04/A05: 18,000 mm or seven storeys, each sufficient alone', () => {
    assert.equal(classify({ ...ENGLAND_HIGH_RISE, topStoreyHeightMm: 17_999, qualifyingStoreys: 6 }, '2026-12-30').predicates.HIGH_RISE.value, 'NO');
    assert.equal(classify({ ...ENGLAND_HIGH_RISE, topStoreyHeightMm: 18_000, qualifyingStoreys: 6 }, '2026-12-30').predicates.HIGH_RISE.value, 'YES');
    assert.equal(classify({ ...ENGLAND_HIGH_RISE, topStoreyHeightMm: 16_000, qualifyingStoreys: 7 }, '2026-12-30').predicates.HIGH_RISE.value, 'YES');
  });

  it('A07: seven verified storeys and no height — high-rise YES, door checks UNKNOWN, and the height named as the fact to verify', () => {
    const result = classify({ ...ENGLAND_HIGH_RISE, topStoreyHeightMm: null, qualifyingStoreys: 7 }, '2026-12-30');
    assert.equal(result.predicates.HIGH_RISE.value, 'YES');
    assert.deepEqual(result.predicates.HIGH_RISE.factsToVerify, [], 'a settled answer asks for nothing');
    assert.equal(result.predicates.DOOR_CHECKS.value, 'UNKNOWN');
    assert.deepEqual(result.predicates.DOOR_CHECKS.factsToVerify, ['topStoreyHeightMm']);
  });

  it('A08: six storeys, no height, common parts unknown — unknown where it matters, and only the decisive facts asked for', () => {
    const result = classify({ ...ENGLAND_HIGH_RISE, topStoreyHeightMm: null, qualifyingStoreys: 6, sharedEvacuationCommonParts: null }, '2026-12-30');
    assert.equal(result.predicates.HIGH_RISE.value, 'UNKNOWN');
    assert.deepEqual(result.predicates.HIGH_RISE.factsToVerify, ['topStoreyHeightMm']);
    assert.equal(result.predicates.BASE_INFO.value, 'UNKNOWN');
    assert.deepEqual(result.predicates.BASE_INFO.factsToVerify, ['sharedEvacuationCommonParts']);
    // A known NO elsewhere in an AND makes an unknown irrelevant: no survey is asked for.
    const commercial = classify({ ...ENGLAND_HIGH_RISE, domesticPremisesCount: 0, topStoreyHeightMm: null }, '2026-12-30');
    assert.equal(commercial.predicates.DOOR_CHECKS.value, 'NO');
    assert.deepEqual(commercial.predicates.DOOR_CHECKS.factsToVerify, []);
  });

  it('A09: Wales has FSA scope from its own date and none of the English regulations; Scotland and Northern Ireland have neither', () => {
    const wales = values(classify({ ...ENGLAND_HIGH_RISE, jurisdiction: 'WALES' }, '2026-12-30'));
    assert.deepEqual(wales, { FSA_SCOPE: 'YES', BASE_INFO: 'NO', DOOR_CHECKS: 'NO', HIGH_RISE: 'NO', SPECIFIED_REP: 'NO' });
    for (const jurisdiction of ['SCOTLAND', 'NORTHERN_IRELAND', 'OTHER'] as const) {
      assert.ok(Object.values(values(classify({ ...ENGLAND_HIGH_RISE, jurisdiction }, '2026-12-30'))).every((v) => v === 'NO'), jurisdiction);
    }
  });

  it('A10: a date before commencement is NO for that rule, on the day before and YES on the day itself', () => {
    assert.equal(classify(ENGLAND_HIGH_RISE, '2023-01-22').predicates.HIGH_RISE.value, 'NO');
    assert.equal(classify(ENGLAND_HIGH_RISE, '2023-01-23').predicates.HIGH_RISE.value, 'YES');
    assert.equal(classify(ENGLAND_HIGH_RISE, '2026-04-05').predicates.SPECIFIED_REP.value, 'NO');
    assert.equal(classify(ENGLAND_HIGH_RISE, '2026-04-06').predicates.SPECIFIED_REP.value, 'YES');
  });

  it('A12: the 2022 and 2025 exclusions apply independently', () => {
    const excluded22 = values(classify({ ...ENGLAND_HIGH_RISE, excluded2022: true }, '2026-12-30'));
    assert.equal(excluded22.HIGH_RISE, 'NO');
    assert.equal(excluded22.SPECIFIED_REP, 'YES');
    assert.equal(excluded22.FSA_SCOPE, 'YES', 'FSA scope does not read the FS22 exclusion');
    const excluded25 = values(classify({ ...ENGLAND_HIGH_RISE, excluded2025: true }, '2026-12-30'));
    assert.equal(excluded25.HIGH_RISE, 'YES');
    assert.equal(excluded25.SPECIFIED_REP, 'NO');
  });

  it('explains every answer: each predicate names the conditions it rested on, with their values', () => {
    const result = classify(ENGLAND_HIGH_RISE, '2026-12-30');
    const codes = result.predicates.HIGH_RISE.conditions.map((condition) => `${condition.code}=${condition.value}`);
    assert.deepEqual(codes, ['ENGLAND=YES', 'FS22_IN_FORCE=YES', 'NOT_EXCLUDED_2022=YES', 'TWO_OR_MORE_HOMES=YES', 'AT_LEAST_18000_MM=YES', 'SEVEN_OR_MORE_STOREYS=YES']);
    assert.ok(result.predicates.HIGH_RISE.conditions.every((condition) => condition.label.length > 5));
  });

  it('refuse facts rather than coerce them: metres for millimetres, a string for a boolean, a negative count, an unknown enum', () => {
    const refused = (input: Record<string, unknown>, field: string) =>
      assert.throws(() => checkFacts(input), (error: unknown) => error instanceof FactError && error.field === field, field);
    refused({ topStoreyHeightMm: 11.001 }, 'topStoreyHeightMm');
    refused({ excluded2022: 'false' }, 'excluded2022');
    refused({ domesticPremisesCount: -1 }, 'domesticPremisesCount');
    refused({ jurisdiction: 'MARS' }, 'jurisdiction');
    refused({ evacuationStrategy: 'PHASED_BY_GUESS' }, 'evacuationStrategy');
    assert.throws(() => classify(ENGLAND_HIGH_RISE, '30/12/2026'), /YYYY-MM-DD/);
  });

  it('take today in England’s calendar, not UTC’s', () => {
    // 23:30 UTC on 31 March 2026 is already 1 April in London (BST).
    assert.equal(londonDate(new Date('2026-03-31T23:30:00Z')), '2026-04-01');
    // In winter London is on UTC.
    assert.equal(londonDate(new Date('2026-12-31T23:30:00Z')), '2026-12-31');
  });
});

describe('operational state and the reg 7(3) condition', () => {
  it('A14: a proposed building is readiness work, an unknown or uncertain one is a review, and a live one is for the Responsible Person', () => {
    assert.equal(operationalState('YES', 'FUTURE'), 'FORECAST_READINESS');
    assert.equal(operationalState('YES', 'ACTUAL'), 'ASSESS_ACTUAL_DUTYHOLDER');
    assert.equal(operationalState('UNKNOWN', 'ACTUAL'), 'REVIEW_REQUIRED');
    assert.equal(operationalState('YES', 'UNCERTAIN'), 'REVIEW_REQUIRED');
    assert.equal(operationalState('NO', 'ACTUAL'), 'NOT_APPLICABLE_TO_THIS_RULE');
  });

  it('R09–R12: report at once when inability is known, at 24 hours if unrepaired, not for a repair inside it, and a person decides the boundary', () => {
    const cases: Array<[Parameters<typeof reportCondition>, string]> = [
      [[3_600, true], 'REPORT_REQUIRED'],
      [[86_399], 'MONITOR_REPAIR'],
      [[86_400], 'REPORT_REQUIRED'],
      [[90_000, false, 86_399], 'REPAIRED_WITHIN_WINDOW_REVIEW_NO_REPORT'],
      [[86_400, false, 86_400], 'BOUNDARY_REVIEW'],
      [[90_000, false, 86_401], 'REPORT_REQUIRED'],
      [[10_000, true, 10_000], 'REPORT_REQUIRED'],
    ];
    for (const [args, expected] of cases) assert.equal(reportCondition(...args), expected, JSON.stringify(args));
  });
});

describe('the draft rule registry', () => {
  it('reads all fifty-eight rules of the seed, refuses none, and identifies the set by its hash', () => {
    const registry = draftRegistry();
    assert.deepEqual(registry.problems, []);
    assert.equal(registry.rules.length, 58);
    assert.equal(registry.status, 'DRAFT_NOT_APPROVED');
    assert.match(registry.contentHash, /^sha256:[0-9a-f]{64}$/);
    assert.ok(registry.rules.every((rule) => rule.status === DRAFT_STATUS));
    const fs22 = registry.rules.filter((rule) => rule.key.startsWith('FS22-')).map((rule) => rule.provision.split(/[(,]/)[0]);
    for (const regulation of ['4', '5', '6', '7', '8', '9', '10', '11']) assert.ok(fs22.includes(regulation), `FS22 regulation ${regulation} is decomposed`);
  });

  it('refuses a rule that claims to be reviewed, would activate, carries an unknown field, or cites anything but legislation.gov.uk', () => {
    const good = draftRegistry().rules.length && JSON.parse(readFileSync(new URL('../src/domain/firesafety/draft_rule_registry.json', import.meta.url), 'utf8')).rules[20];
    assert.ok('rule' in checkRule(good));
    const problems = (patch: Record<string, unknown>) => {
      const result = checkRule({ ...good, ...patch });
      return 'problems' in result ? result.problems.join('; ') : '';
    };
    assert.match(problems({ status: 'PUBLISHED' }), /nothing in the seed may claim to be reviewed/);
    assert.match(problems({ production_activation: true }), /production_activation/);
    assert.match(problems({ requires_human_verification: false }), /requires_human_verification/);
    assert.match(problems({ eval: 'process.exit()' }), /unknown field eval/);
    assert.match(problems({ source_url: 'https://example.com/law' }), /legislation\.gov\.uk/);
    assert.match(problems({ applies_predicate: 'ALWAYS' }), /applies_predicate/);
    assert.match(problems({ trigger_actions: ['rm.rf'] }), /not a known trigger/);
    assert.match(problems({ deadline: { type: 'CONDITION_24H_ASAP', condition_seconds: 3600 } }), /86400/);
  });

  it('never throws on a broken file: it reports what it refused and evaluates what it read', () => {
    const unreadable = parseRegistry('{ not json');
    assert.equal(unreadable.rules.length, 0);
    assert.equal(unreadable.problems[0]!.message, 'not valid JSON');
    const mixed = parseRegistry(JSON.stringify({ schema_version: 't', status: 'DRAFT_NOT_APPROVED', rules: [{ key: 'BAD' }, JSON.parse(readFileSync(new URL('../src/domain/firesafety/draft_rule_registry.json', import.meta.url), 'utf8')).rules[0]] }));
    assert.equal(mixed.rules.length, 1);
    assert.ok(mixed.problems.length > 0 && mixed.problems.every((problem) => problem.key === 'BAD'));
  });
});

describe('what each rule would mean for a building', () => {
  it('labels every row advisory, accounts for every rule, and gives no overall score', () => {
    const result = evaluateRules(classify(ENGLAND_HIGH_RISE, '2026-12-30'), 'ACTUAL', 'CURRENT');
    assert.equal(result.rules.length, 58);
    assert.equal(Object.values(result.counts).reduce((a, b) => a + b, 0), 58);
    assert.ok(result.rules.every((row) => row.advisory === true && row.ruleStatus === DRAFT_STATUS));
    assert.equal(JSON.stringify(result).includes('compliant'), false);
    assert.equal(result.rules.find((row) => row.key === 'FS22-07-REPORT')!.state, 'ACTIVE_PENDING');
    assert.equal(result.rules.find((row) => row.key === 'FS22-07-REPORT')!.onlyWhen, 'QUALIFYING_FAULT_AND_CANNOT_RECTIFY_WITHIN_24H');
    assert.equal(result.rules.find((row) => row.key === 'FSO-FRA-01')!.state, 'APPLICABILITY_UNKNOWN', 'an assessment rule is never decided by a threshold');
  });

  it('A14: the same tower proposed is FORECAST, never ACTIVE_PENDING, even where the scope was entered as actual', () => {
    const proposed = evaluateRules(classify(ENGLAND_HIGH_RISE, '2026-12-30'), 'ACTUAL', 'PROPOSED');
    assert.equal(proposed.counts.ACTIVE_PENDING, 0);
    assert.ok(proposed.counts.FORECAST > 0);
  });

  it('a mid-rise stay-put block: door checks and resident information, no high-rise duties, no REP25', () => {
    const result = evaluateRules(classify({ ...ENGLAND_HIGH_RISE, domesticPremisesCount: 30, topStoreyHeightMm: 14_200, qualifyingStoreys: 5 }, '2026-12-30'), 'ACTUAL', 'CURRENT');
    const state = (key: string) => result.rules.find((row) => row.key === key)!.state;
    assert.equal(state('FS22-10-FLAT'), 'ACTIVE_PENDING');
    assert.equal(state('FS22-10-COMMUNAL'), 'ACTIVE_PENDING');
    assert.equal(state('FS22-09-DISPLAY'), 'ACTIVE_PENDING');
    assert.equal(state('FS22-04-INSTALL'), 'NOT_APPLICABLE');
    assert.equal(state('REP25-13-PLAN'), 'NOT_APPLICABLE');
    assert.equal(state('REP25-14-BOX-CAPACITY'), 'NOT_APPLICABLE');
  });

  it('REP25 reg 14 box: a 12.5 m simultaneous block is UNKNOWN until the authority’s choice of paper is known, never NO', () => {
    const result = evaluateRules(classify({ ...ENGLAND_HIGH_RISE, topStoreyHeightMm: 12_500, qualifyingStoreys: 4, evacuationStrategy: 'SIMULTANEOUS' }, '2026-12-30'), 'ACTUAL', 'CURRENT');
    const box = result.rules.find((row) => row.key === 'REP25-14-BOX-CAPACITY')!;
    assert.equal(box.predicate, 'UNKNOWN');
    assert.equal(box.state, 'APPLICABILITY_UNKNOWN');
    assert.equal(result.rules.find((row) => row.key === 'REP25-13-PLAN')!.state, 'ACTIVE_PENDING');
  });
});

describe('the building register', () => {
  let platform: Platform;
  let seed: SeedResult;
  let buildingId = '';
  const company = (who: string): EngineContext => platform.context(seed.users[who]!.auth, `${seed.tenantId}-governance`, { source: 'WEB' });
  const refused = (fn: () => unknown, code: string) => assert.throws(fn, (error: { code?: string }) => error.code === code, `expected ${code}`);
  const factsFor = (overrides: Record<string, unknown> = {}) => ({
    jurisdiction: 'ENGLAND',
    domesticPremisesCount: 80,
    topStoreyHeightMm: 21_000,
    qualifyingStoreys: 8,
    sharedEvacuationCommonParts: true,
    excluded2022: false,
    excluded2025: false,
    evacuationStrategy: 'STAY_PUT',
    fsoApplicable: true,
    ...overrides,
  });

  before(async () => {
    platform = new Platform();
    seed = await seedDemoProject(platform);
  });

  it('registers a building on the company’s record with the projects that work on it, and refuses a duplicate UPRN', () => {
    const building = fire.registerBuilding(company('fm'), {
      name: 'Harbour Court',
      address: '1 Harbour Road, Bristol',
      postcode: 'BS1 1AA',
      uprn: '100012345678',
      jurisdiction: 'ENGLAND',
      operationalStatus: 'OCCUPIED',
      projectIds: [seed.projectId],
    });
    buildingId = building.buildingId;
    assert.equal(building.version, 1);
    refused(() => fire.registerBuilding(company('fm'), { name: 'Same place', address: '1 Harbour Road, Bristol', uprn: '100012345678', jurisdiction: 'ENGLAND', operationalStatus: 'OCCUPIED' }), 'FIRE_BUILDING_DUPLICATE');
    refused(() => fire.registerBuilding(company('fm'), { name: 'Elsewhere', address: '2 Harbour Road, Bristol', jurisdiction: 'ENGLAND', operationalStatus: 'OCCUPIED', projectIds: ['not-a-project'] }), 'FIELD_INVALID');
    const detail = fire.buildingDetail(company('qs'), buildingId);
    assert.equal(detail.projects[0]!.projectId, seed.projectId);
    assert.equal(detail.current, null, 'no verified profile yet');
  });

  it('refuses the register to a role without the area, and writes to a reader', () => {
    refused(() => fire.listBuildings(platform.context(seed.users.regulator!.auth, `${seed.tenantId}-governance`, { source: 'WEB' })), 'ACCESS_DENIED');
    refused(() => fire.registerBuilding(company('qs'), { name: 'Not mine', address: '3 Harbour Road, Bristol', jurisdiction: 'ENGLAND', operationalStatus: 'OCCUPIED' }), 'ACCESS_DENIED');
  });

  it('keeps buildings on the company record, never on a project', () => {
    refused(() => fire.listBuildings(platform.context(seed.users.fm!.auth, seed.projectId, { source: 'WEB' })), 'FIRE_SAFETY_COMPANY_RECORD');
  });

  it('drafts a profile, and only a second person who states their competence may verify it', () => {
    const draft = fire.draftProfile(company('fm'), buildingId, {
      purpose: 'CURRENT',
      facts: factsFor({ topStoreyHeightMm: null }),
      dutyScope: 'ACTUAL',
      measurementBasis: 'Storeys counted on site; top storey height to be surveyed per ADB Appendix D',
      evidence: [{ reference: 'Survey SV-014 rev B', note: 'Floor count only' }],
    });
    assert.equal(draft.revision, 1);
    assert.equal(draft.state, 'DRAFT');
    refused(() => fire.draftProfile(company('safety'), buildingId, { purpose: 'CURRENT', facts: factsFor(), dutyScope: 'ACTUAL', measurementBasis: 'A second draft while the first is open' }), 'FIRE_PROFILE_DRAFT_OPEN');
    const preview = fire.buildingDetail(company('fm'), buildingId);
    assert.equal(preview.current, null, 'a draft is never the building’s position');
    assert.equal(preview.drafts[0]!.classification.predicates.HIGH_RISE.value, 'YES', 'the draft is previewed so the verifier sees what they sign');
    assert.equal(preview.drafts[0]!.classification.predicates.DOOR_CHECKS.value, 'UNKNOWN');

    refused(() => fire.decideProfile(company('fm'), buildingId, 1, { decision: 'VERIFY', competence: 'Fire safety manager, IFE member', attestation: true }), 'FIRE_PROFILE_SELF_DECISION');
    refused(() => fire.decideProfile(company('pm'), buildingId, 1, { decision: 'VERIFY', competence: 'Project manager', attestation: true }), 'ACCESS_DENIED');
    refused(() => fire.decideProfile(company('safety'), buildingId, 1, { decision: 'VERIFY', competence: 'Fire safety manager, IFE member' }), 'FIELD_INVALID');
    refused(() => fire.decideProfile(company('safety'), buildingId, 1, { decision: 'VERIFY', competence: 'short', attestation: true }), 'FIELD_INVALID');
    const verified = fire.decideProfile(company('safety'), buildingId, 1, { decision: 'VERIFY', competence: 'Fire safety manager, IFE member, five years on residential blocks', attestation: true });
    assert.equal(verified.state, 'VERIFIED');
    assert.equal(verified.verifiedBy, seed.users.safety!.id);
    refused(() => fire.decideProfile(company('owner'), buildingId, 1, { decision: 'REJECT', note: 'Changed my mind about this one' }), 'FIRE_PROFILE_DECIDED');

    const detail = fire.buildingDetail(company('pm'), buildingId);
    assert.equal(detail.current!.profile.revision, 1);
    assert.equal(detail.current!.classification.predicates.HIGH_RISE.value, 'YES');
    assert.equal(detail.current!.rules.counts.ACTIVE_PENDING > 0, true);
  });

  it('supersedes the verified revision when the next is verified, and keeps both on the record', () => {
    fire.draftProfile(company('safety'), buildingId, { purpose: 'CURRENT', facts: factsFor(), dutyScope: 'ACTUAL', measurementBasis: 'Top storey surveyed at 21,000 mm per ADB Appendix D, survey SV-019' });
    fire.decideProfile(company('fm'), buildingId, 2, { decision: 'VERIFY', competence: 'Building manager trained in FS22 duties, reviewed survey SV-019', attestation: true });
    const detail = fire.buildingDetail(company('fm'), buildingId);
    assert.equal(detail.current!.profile.revision, 2);
    assert.equal(detail.current!.classification.predicates.DOOR_CHECKS.value, 'YES');
    const first = detail.history.find((profile) => profile.revision === 1)!;
    assert.equal(first.state, 'SUPERSEDED');
    assert.equal(first.supersededByRevision, 2);
    assert.equal(first.verifiedBy, seed.users.safety!.id, 'who verified it stays on the record');
  });

  it('rejects a draft with the reason and leaves the verified position alone; a proposed profile is readiness only', () => {
    fire.draftProfile(company('fm'), buildingId, { purpose: 'CURRENT', facts: factsFor({ domesticPremisesCount: 1 }), dutyScope: 'ACTUAL', measurementBasis: 'Typed from memory, needs checking' });
    refused(() => fire.decideProfile(company('safety'), buildingId, 3, { decision: 'REJECT' }), 'FIELD_INVALID');
    assert.equal(fire.decideProfile(company('safety'), buildingId, 3, { decision: 'REJECT', note: 'Eighty flats on the lease register, not one' }).state, 'REJECTED');
    assert.equal(fire.buildingDetail(company('fm'), buildingId).current!.profile.revision, 2);

    fire.draftProfile(company('fm'), buildingId, { purpose: 'PROPOSED', facts: factsFor({ qualifyingStoreys: 10, topStoreyHeightMm: 27_000 }), dutyScope: 'FUTURE', measurementBasis: 'Two-storey roof extension, design stage 3 drawings A-200' });
    fire.decideProfile(company('owner'), buildingId, 4, { decision: 'VERIFY', competence: 'Director responsible for the estate, reviewed with the fire engineer', attestation: true });
    const detail = fire.buildingDetail(company('fm'), buildingId);
    assert.equal(detail.proposed!.rules.counts.ACTIVE_PENDING, 0);
    assert.ok(detail.proposed!.rules.counts.FORECAST > 0);
    assert.equal(detail.current!.profile.revision, 2, 'an occupied building’s current duties continue whatever is proposed');
    const listed = fire.listBuildings(company('fm')).buildings.find((building) => building.buildingId === buildingId)!;
    assert.equal(listed.current!.predicates.HIGH_RISE, 'YES');
    assert.equal(listed.proposed!.revision, 4);
    assert.equal(listed.draftsAwaitingVerification, 0);
  });

  it('records dutyholders without needing an account, several Responsible Persons at once, and ends one with its reason', () => {
    const today = londonDate();
    const rp = fire.assignDutyholder(company('fm'), buildingId, {
      role: 'RESPONSIBLE_PERSON',
      organisation: 'Harbour Court Management Company Ltd',
      personName: 'Dana Okafor',
      scope: 'Common parts and external walls',
      basis: 'Freeholder’s management company: control of the common parts under the lease',
      ukAddress: '10 Quay Street, Bristol BS1 4DB',
      contact: 'fire@harbourcourt.example',
      effectiveFrom: '2024-01-01',
    });
    fire.assignDutyholder(company('fm'), buildingId, { role: 'RESPONSIBLE_PERSON', organisation: 'Ground floor café operator', scope: 'Ground floor commercial unit', basis: 'Tenant in control of the commercial unit under its lease', effectiveFrom: '2025-06-01' });
    assert.equal(fire.listBuildings(company('fm')).buildings.find((b) => b.buildingId === buildingId)!.responsiblePersons, 2);
    refused(() => fire.endDutyholder(company('fm'), buildingId, rp.assignmentId, { endedOn: '2023-12-31', reason: 'Before it began' }), 'FIELD_INVALID');
    const ended = fire.endDutyholder(company('fm'), buildingId, rp.assignmentId, { endedOn: today, reason: 'Management transferred to a new agent' });
    assert.equal(ended.endedOn, today);
    refused(() => fire.endDutyholder(company('fm'), buildingId, rp.assignmentId, { endedOn: today, reason: 'Twice over' }), 'FIRE_DUTYHOLDER_ENDED');
    const detail = fire.buildingDetail(company('fm'), buildingId);
    assert.equal(detail.dutyholders.length, 2, 'an ended assignment stays on the record');
    assert.equal(detail.dutyholders.find((d) => d.assignmentId === rp.assignmentId)!.inForce, false);
  });

  it('amends a building, refuses a change that changes nothing, and refuses another company’s building as not found', () => {
    assert.equal(fire.amendBuilding(company('fm'), buildingId, { operationalStatus: 'PARTLY_OCCUPIED' }).operationalStatus, 'PARTLY_OCCUPIED');
    refused(() => fire.amendBuilding(company('fm'), buildingId, { operationalStatus: 'PARTLY_OCCUPIED' }), 'FIRE_BUILDING_UNCHANGED');
    const other = platform.createTenant({ legalName: 'Another Estates Ltd', jurisdiction: 'GB', defaultCurrency: 'GBP', tier: 'TEAM', package: 'CORE_PROJECT', enterpriseName: 'Another Estates' });
    const stranger = platform.createUser({ tenantId: other.tenant.id, name: 'Sam Stranger', email: 'sam@another-estates.example', roles: ['OWNER'] });
    const theirs = platform.context(authOf(platform, stranger.id), `${other.tenant.id}-governance`, { source: 'WEB' });
    assert.equal(fire.listBuildings(theirs).buildings.length, 0, 'another company sees none of these buildings');
    refused(() => fire.buildingDetail(theirs, buildingId), 'NOT_FOUND');
    refused(() => fire.draftProfile(theirs, buildingId, { purpose: 'CURRENT', facts: factsFor(), dutyScope: 'ACTUAL', measurementBasis: 'An attempt across companies' }), 'NOT_FOUND');
  });

  it('writes nothing an agent could have authored: every fire safety event is human-only', async () => {
    const { EVENT_TYPES } = await import('../src/goldenthread/eventTypes.ts');
    const own = EVENT_TYPES.filter((definition) => definition.code.startsWith('FIRE_'));
    assert.equal(own.length, 51);
    assert.ok(own.every((definition) => definition.aiAllowed === false));
  });
});

describe('the fire safety routes', () => {
  let platform: Platform;
  let seed: SeedResult;
  let server: Server;
  let base = '';
  const token = (who: string) => {
    const auth = seed.users[who]!.auth;
    return issueTokens({ actorId: auth.actorId, tenantId: auth.tenantId, partyId: auth.partyId, roles: auth.roles, mfaSatisfied: true }).accessToken;
  };
  async function call(method: string, path: string, who: string, payload?: unknown) {
    const response = await fetch(`${base}${path}`, {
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
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  after(() => server.close());

  it('carries a building from registration to a verified position over HTTP, with names and the advisory notice', async () => {
    const created = await call('POST', '/v1/fire-safety/buildings', 'fm', { name: 'Quay House', address: '4 Quay Street, Bristol', jurisdiction: 'ENGLAND', operationalStatus: 'OCCUPIED', projectIds: [seed.projectId] });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const id = created.body.buildingId as string;
    const drafted = await call('POST', `/v1/fire-safety/buildings/${id}/profiles`, 'fm', {
      purpose: 'CURRENT',
      dutyScope: 'ACTUAL',
      measurementBasis: 'Measured survey QH-01, ADB Appendix D method',
      facts: { jurisdiction: 'ENGLAND', domesticPremisesCount: 30, topStoreyHeightMm: 12_500, qualifyingStoreys: 5, sharedEvacuationCommonParts: true, excluded2022: false, excluded2025: false, evacuationStrategy: 'STAY_PUT', fsoApplicable: true },
      evidence: [{ reference: 'Survey QH-01', note: 'rev A' }],
    });
    assert.equal(drafted.status, 201, JSON.stringify(drafted.body));
    const selfDecision = await call('POST', `/v1/fire-safety/buildings/${id}/profiles/${drafted.body.revision}/decision`, 'fm', { decision: 'VERIFY', competence: 'Facilities manager, read the survey', attestation: true });
    assert.equal(selfDecision.status, 403);
    const verified = await call('POST', `/v1/fire-safety/buildings/${id}/profiles/${drafted.body.revision}/decision`, 'safety', { decision: 'VERIFY', competence: 'Chartered fire engineer; checked survey QH-01 on site', attestation: true });
    assert.equal(verified.status, 201, JSON.stringify(verified.body));
    const detail = await call('GET', `/v1/fire-safety/buildings/${id}`, 'qs');
    assert.equal(detail.status, 200);
    assert.match(detail.body.notice, /draft/i);
    assert.equal(detail.body.current.classification.predicates.DOOR_CHECKS.value, 'YES');
    assert.equal(detail.body.current.classification.predicates.HIGH_RISE.value, 'NO');
    assert.notEqual(detail.body.names[detail.body.current.profile.verifiedBy], detail.body.current.profile.verifiedBy, 'the verifier is named, not shown as an id');
    const list = await call('GET', '/v1/fire-safety/buildings', 'pm');
    assert.equal(list.status, 200);
    assert.equal(list.body.buildings.find((b: { buildingId: string }) => b.buildingId === id).current.predicates.DOOR_CHECKS, 'YES');
  });

  it('refuses facts the schema does not allow, a bad date, a role without the area and an unknown building', async () => {
    const created = await call('POST', '/v1/fire-safety/buildings', 'fm', { name: 'Mill Lane', address: '9 Mill Lane, Bristol', jurisdiction: 'ENGLAND', operationalStatus: 'PROPOSED' });
    const id = created.body.buildingId as string;
    const metres = await call('POST', `/v1/fire-safety/buildings/${id}/profiles`, 'fm', { purpose: 'PROPOSED', dutyScope: 'FUTURE', measurementBasis: 'From the stage 3 drawings', facts: { topStoreyHeightMm: 18.5 } });
    assert.equal(metres.status, 400, 'a height in metres is refused, never rounded');
    const word = await call('POST', `/v1/fire-safety/buildings/${id}/profiles`, 'fm', { purpose: 'PROPOSED', dutyScope: 'FUTURE', measurementBasis: 'From the stage 3 drawings', facts: { excluded2022: 'no' } });
    assert.equal(word.status, 400);
    assert.equal((await call('GET', '/v1/fire-safety/buildings?asOf=31-12-2026', 'fm')).status, 422);
    assert.equal((await call('GET', '/v1/fire-safety/buildings?asOf=2023-01-22', 'fm')).status, 200);
    assert.equal((await call('GET', '/v1/fire-safety/buildings', 'regulator')).status, 403);
    assert.equal((await call('POST', '/v1/fire-safety/buildings', 'qs', { name: 'Not mine', address: '3 Harbour Road, Bristol', jurisdiction: 'ENGLAND', operationalStatus: 'OCCUPIED' })).status, 403);
    assert.equal((await call('GET', '/v1/fire-safety/buildings/no-such-building', 'fm')).status, 404);
    assert.equal((await call('GET', '/v1/fire-safety/rules', 'operator')).status, 403, 'the platform operator does not read a company’s register');
  });

  it('publishes the rule set with every rule a draft and the action registry in shadow mode', async () => {
    const rules = await call('GET', '/v1/fire-safety/rules', 'designer');
    assert.equal(rules.status, 200);
    assert.equal(rules.body.rules.length, 58);
    assert.ok(rules.body.rules.every((rule: { status: string }) => rule.status === DRAFT_STATUS));
    assert.equal(rules.body.actions.mode, 'SHADOW');
    assert.deepEqual(rules.body.problems, []);
  });
});

describe('the fire safety register watch', () => {
  it('reports what the record is missing and nothing about what the law requires', async () => {
    const { fireSafetyFindings, fireSafetyWatchAgent } = await import('../src/agents/firesafety.ts');
    const platform = new Platform();
    const seed = await seedDemoProject(platform);
    const company = (who: string): EngineContext => platform.context(seed.users[who]!.auth, `${seed.tenantId}-governance`, { source: 'WEB' });
    const building = fire.registerBuilding(company('fm'), { name: 'Dock Lane', address: '5 Dock Lane, Bristol', jurisdiction: 'ENGLAND', operationalStatus: 'OCCUPIED' });
    const today = londonDate();
    const keys = (on: string) => fireSafetyFindings(company('owner'), on).map((finding) => finding.key.split(':').slice(0, 2).join(':')).sort();

    assert.deepEqual(keys(today), ['fire:no-responsible-person', 'fire:no-verified-profile']);

    const draft = fire.draftProfile(company('fm'), building.buildingId, {
      purpose: 'CURRENT',
      dutyScope: 'ACTUAL',
      measurementBasis: 'Storeys counted from the as-built sections',
      facts: { jurisdiction: 'ENGLAND', domesticPremisesCount: 40, topStoreyHeightMm: null, qualifyingStoreys: 7, sharedEvacuationCommonParts: true, excluded2022: false, excluded2025: false, evacuationStrategy: 'STAY_PUT', fsoApplicable: true },
    });
    const later = new Date(Date.parse(`${today}T12:00:00Z`) + 20 * 86_400_000).toISOString().slice(0, 10);
    assert.ok(keys(later).includes('fire:draft-waiting'), 'a draft unverified for twenty days is reported');
    assert.ok(!keys(today).includes('fire:draft-waiting'), 'and not on the day it was drafted');

    fire.decideProfile(company('safety'), building.buildingId, draft.revision, { decision: 'VERIFY', competence: 'Fire engineer; checked the sections', attestation: true });
    fire.assignDutyholder(company('fm'), building.buildingId, { role: 'RESPONSIBLE_PERSON', organisation: 'Dock Lane RMC Ltd', scope: 'Common parts', basis: 'Freeholder; control of the common parts', effectiveFrom: today });

    const findings = fireSafetyFindings(company('owner'), today);
    assert.deepEqual(findings.map((finding) => finding.key.split(':').slice(0, 2).join(':')).sort(), ['fire:no-evacuation-plan', 'fire:no-resident-instructions', 'fire:unknown-predicates']);
    const unknown = findings.find((finding) => finding.key.startsWith('fire:unknown-predicates'))!;
    assert.match(unknown.summary, /fire door checks.*unknown.*top storey height/i, 'it names the predicate and the fact that would settle it, in words');
    assert.equal(unknown.evidence[0]!.refType, 'FireBuildingProfile');
    for (const finding of findings) assert.doesNotMatch(`${finding.summary} ${finding.consequence}`, /\bcompliant\b|\bmust\b|\bbreach\b/i);

    assert.equal(fireSafetyWatchAgent.mandate.maxUnattended, 'OBSERVE');
    assert.deepEqual(fireSafetyWatchAgent.mandate.proposes, []);
  });
});
