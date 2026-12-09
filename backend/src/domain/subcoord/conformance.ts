import { createHash, randomUUID } from 'node:crypto';
import * as aiclearance from '../aiclearance.ts';
import * as meetings from '../meetings.ts';
import * as procurement from '../procurement.ts';
import * as authority from '../purchasing/authority.ts';
import * as payments from '../purchasing/payments.ts';
import * as structure from '../structure.ts';
import * as supplychain from '../supplychain.ts';
import * as cost from '../../engines/cost.ts';
import * as handover from '../../engines/handover.ts';
import * as planning from '../../engines/planning.ts';
import type { EngineContext } from '../../engines/context.ts';
import type { AuthContext } from '../../identity/auth.ts';
import type { Platform } from '../../platform.ts';
import { authOf, type SeedResult } from '../../seed.ts';
import * as assist from './assist.ts';
import * as commercialLinks from './commercial.ts';
import * as faces from './interfaces.ts';
import * as packages from './packages.ts';
import * as programme from './programme.ts';

/**
 * Whether the coordination assistant's eleven tasks work against the providers
 * a deployment actually has.
 *
 * The unit suite proves each task against a stub that answers in the shape the
 * platform expects. What it cannot prove is that a real model, sent the real
 * schema, gives back something the platform's own validator keeps — and both
 * live faults this platform has had were exactly there: a schema one vendor's
 * proto could not express, and a response shape nothing was reading. So this
 * builds one coordination scenario on a **throwaway** platform (the evaluation
 * harness's own) and runs every task through whatever providers that run uses.
 *
 * - **PASS** — the provider answered and at least one proposal survived the
 *   same validation a proposal on a real project goes through.
 * - **FAIL** — the provider errored, or it answered and nothing it said
 *   survived; the reasons the validator dropped each answer are the detail.
 * - **NOT_RUN** — there was no model to ask (the local engines), and that is
 *   said rather than counted as a pass.
 *
 * The scenario is invented and lives only on the throwaway platform. Because it
 * is invented, the providers are cleared on the throwaway tenant to receive its
 * commercial fixtures (a valuation, a tender line) — the deployment's own
 * clearance, and every customer's, is untouched. What a provider is cleared for
 * in real use is reported by the provider probe, not here.
 */

export type ConformanceOutcome = 'PASS' | 'FAIL' | 'NOT_RUN';
export type ConformanceResult = { task: assist.AssistTask; outcome: ConformanceOutcome; detail: string };

const h = (label: string) => createHash('sha256').update(label).digest('hex');
const iso = (days: number) => new Date(Date.now() + days * 86_400_000).toISOString();
const key = () => `conformance-${randomUUID()}`;

type Run = { who: string; input: Record<string, string>; on: 'CONSTRUCTION' | 'HANDOVER'; label?: string };

/** The scenario, and for each task the runs to make — prepared when the task's turn comes. */
type Scenario = {
  construction: (who: string) => EngineContext;
  handoverProject: (who: string) => EngineContext;
  prepare: (task: assist.AssistTask) => Run[];
  /** What a person would do with a run's answer before the next task reads it. */
  after: (task: assist.AssistTask, run: Run) => void;
};

/**
 * The order the tasks run in. Each finds what it reads: the interface is
 * suggested before one is recorded and its evidence triaged, the programme is
 * matched before the forecast that slips it, a revision is compared before
 * the package is let and chased for closeout.
 */
const ORDER: readonly assist.AssistTask[] = [
  'INTERFACE_SUGGESTIONS', 'OWNER_SUGGESTIONS', 'EVIDENCE_TRIAGE', 'EXCEPTION_SUMMARY', 'TENDER_SCOPE_EXTRACTION',
  'WBS_ASSET_MATCHING', 'SCHEDULE_IMPACT_DRAFT', 'VERSION_COMPARISON', 'CLOSEOUT_CHECKS', 'MINUTES_TO_ACTIONS', 'CLAIM_LINE_MATCHING',
];

/** Run every offered task once against the scenario. */
export async function assistConformance(platform: Platform, seed: SeedResult): Promise<ConformanceResult[]> {
  let scenario: Scenario;
  try {
    scenario = buildScenario(platform, seed);
  } catch (error) {
    // A fixture that cannot be built is a fault in this check, said as such for every task.
    const detail = `the scenario could not be built: ${(error as Error).message}`;
    return assist.OFFERED.map((task) => ({ task, outcome: 'FAIL' as const, detail }));
  }
  const results: ConformanceResult[] = [];
  for (const task of [...ORDER, ...assist.OFFERED.filter((entry) => !ORDER.includes(entry))]) {
    if (!assist.OFFERED.includes(task)) continue;
    let runs: Run[];
    try {
      runs = scenario.prepare(task);
    } catch (error) {
      results.push({ task, outcome: 'FAIL', detail: `the scenario could not be prepared for it: ${(error as Error).message}` });
      continue;
    }
    if (runs.length === 0) {
      results.push({ task, outcome: 'FAIL', detail: 'the scenario has nothing for this task — the check needs extending with it' });
      continue;
    }
    const parts: Array<{ outcome: ConformanceOutcome; detail: string }> = [];
    for (const entry of runs) {
      const ctx = entry.on === 'HANDOVER' ? scenario.handoverProject(entry.who) : scenario.construction(entry.who);
      parts.push(await runOne(ctx, task, entry.input, entry.label));
      try {
        scenario.after(task, entry);
      } catch (error) {
        parts.push({ outcome: 'FAIL', detail: `the scenario could not move on after it: ${(error as Error).message}` });
      }
    }
    const outcome: ConformanceOutcome = parts.some((part) => part.outcome === 'FAIL') ? 'FAIL' : parts.every((part) => part.outcome === 'NOT_RUN') ? 'NOT_RUN' : 'PASS';
    results.push({ task, outcome, detail: parts.map((part) => part.detail).join(' · ') });
  }
  return results;
}

async function runOne(ctx: EngineContext, task: assist.AssistTask, input: Record<string, string>, label?: string): Promise<{ outcome: ConformanceOutcome; detail: string }> {
  const prefix = label ? `${label}: ` : '';
  try {
    const run = await assist.runAssist(ctx, task, input);
    if (run.outcome === 'ASSISTED') {
      return { outcome: 'PASS', detail: `${prefix}${run.provider ?? 'a provider'}${run.modelClass ? ` (${run.modelClass})` : ''} answered; ${run.proposed} kept, ${run.dropped} dropped${run.droppedReasons.length ? ` (${run.droppedReasons.slice(0, 2).join('; ')})` : ''}` };
    }
    if (run.outcome === 'MANUAL_FALLBACK' && /needs a reasoning model/i.test(run.reason)) {
      return { outcome: 'NOT_RUN', detail: `${prefix}no model to ask — only the local stand-in answered, which suggests nothing. The live check needs a run against the configured providers on a deployment whose AI_MODE is not local` };
    }
    if (run.outcome === 'OUTPUT_REJECTED') {
      return { outcome: 'FAIL', detail: `${prefix}${run.provider ?? 'the provider'} answered and nothing survived the platform's checks: ${run.droppedReasons.slice(0, 4).join('; ') || run.reason}` };
    }
    return { outcome: 'FAIL', detail: `${prefix}${run.reason}` };
  } catch (error) {
    const code = (error as { code?: string }).code;
    return { outcome: 'FAIL', detail: `${prefix}refused${code ? ` (${code})` : ''}: ${String((error as Error).message).slice(0, 300)}` };
  }
}

function buildScenario(platform: Platform, seed: SeedResult): Scenario {
  const working = seed.workingProjects.find((entry) => entry.phase === 'CONSTRUCTION');
  if (!working) throw new Error('the demonstration has no project in construction');
  const project = working.projectId;
  const construction = (who: string): EngineContext => platform.context(seed.users[who]!.auth, project, { source: 'WEB' });
  const handoverProject = (who: string): EngineContext => platform.context(seed.users[who]!.auth, seed.projectId, { source: 'WEB' });
  const company = (who: string) => platform.context(seed.users[who]!.auth, `${seed.tenantId}-governance`, { source: 'WEB' });
  const version = (refType: string, id: string) => platform.ledger.get({ refType, refId: id })!.version;

  platform.setModuleGrant({ moduleId: 'SUBCONTRACTOR_COORDINATION', tenantId: seed.tenantId, status: 'ACTIVE', reason: 'Assistant conformance check', decidedBy: seed.users.operator!.id });
  platform.wallet(seed.tenantId).topUp(1_000_000, 'Assistant conformance check');
  // Invented fixtures, so every provider is cleared for them on this throwaway tenant only.
  for (const provider of construction('owner').orchestrator.transmittingProviders()) {
    aiclearance.grantClearance(company('owner'), { provider, level: 'COMMERCIAL_L3', reason: 'Invented fixtures on a throwaway evaluation tenant' });
  }

  const civils = String(platform.ledger.listByTenant(seed.tenantId, 'Supplier').find((record) => record.state.partyId === 'SUP-NORTHSTONE')!.refId);
  supplychain.registerSupplier(construction('qs'), { partyId: 'SUP-CONFORMANCE-ELEC', legalName: 'Voltline Electrical Ltd', trades: ['ELECTRICAL'], contactName: 'Contracts', contactEmail: 'contracts@voltline.example', countryCode: 'GB' });
  const make = (on: (who: string) => EngineContext, name: string, code: string, scopeOfWorks: string, inclusions: string[] = [], exclusions: string[] = []) => {
    const { packageId } = structure.createScopePackage(on('pm'), { name, discipline: name, scopeOfWorks, inclusions, exclusions, acceptanceCriteria: [], estimatedValueMinor: 0, designResponsibility: 'CONTRACTOR' });
    packages.profilePackage(on('pm'), packageId, { code, trade: name, ownerName: 'Priya Shah (PM)' });
    return packageId;
  };

  // Two trades meeting in one trench: civils lays the ducts the electrical cable is pulled through.
  const CIV = make(construction, 'Civils', 'CIV', 'Supply and install 120 m of HV ducts in trench T1 between grid A and D, with draw pits at each change of direction, each duct mandrel proven.', ['Draw pits at each change of direction'], ['Slab penetrations']);
  packages.draftScope(construction('pm'), CIV, { basedOn: 0, units: [
    { key: 'CIV-DUCT', deliverable: 'HV duct route, 120 m', location: 'Trench T1, grid A to D', workType: 'INSTALL', quantity: '120', unit: 'm', acceptanceCriteria: ['Mandrel proven on every duct'] },
    { key: 'CIV-PIT', deliverable: 'Draw pits at each change of direction', location: 'Trench T1', workType: 'INSTALL', acceptanceCriteria: ['Lid fitted and level'] },
  ] });
  packages.issueScope(construction('pm'), CIV);
  const ELE = make(construction, 'Electrical', 'ELE', 'Pull the HV cable through the civils ducts in trench T1 and terminate it in the switchroom.');
  packages.draftScope(construction('pm'), ELE, { basedOn: 0, units: [
    { key: 'ELE-PULL', deliverable: 'HV cable pull through the ducts', location: 'Trench T1', workType: 'INSTALL', acceptanceCriteria: ['Insulation resistance tested'] },
    { key: 'ELE-TERM', deliverable: 'HV cable terminations', location: 'Switchroom', workType: 'INSTALL', acceptanceCriteria: ['Torque recorded'] },
  ] });
  packages.issueScope(construction('pm'), ELE);
  packages.assignScope(construction('pm'), { packageId: CIV, scopeKey: 'CIV-DUCT', role: 'EXECUTE', supplierId: civils, primaryName: 'Dan Hale', from: iso(-1) });
  packages.assignScope(construction('pm'), { packageId: CIV, scopeKey: 'CIV-PIT', role: 'EXECUTE', supplierId: civils, primaryName: 'Dan Hale', from: iso(-1) });

  // A package written only as text, with the tender's requirement for it.
  const EAR = make(construction, 'Earthing', 'EAR', 'Earthing and bonding to the switchroom and the HV equipment, tested on completion.');
  platform.ledger.commit({ tenantId: seed.tenantId, projectId: project, actor: { refType: 'User', refId: seed.users.qs!.id }, source: 'WEB', correlationId: key(), eventType: 'ITT_ANALYSED', entity: { refType: 'ITTAnalysis', refId: 'ITT-CONFORMANCE' }, nextState: {
    id: 'ITT-CONFORMANCE', reference: 'ITT-1',
    matrix: [{ reference: 'T.3', category: 'TECHNICAL', requirement: 'Provide earthing and bonding to the switchroom to BS 7430, earth resistance below 1 ohm', mandatory: true, owner: 'EPC', evidenceRequired: 'Test certificate', status: 'UNKNOWN', source: { document: 'Employer Requirements.pdf', page: 14, clause: '3.2', quote: 'earthing and bonding to the switchroom', located: true } }],
  } });

  // The programme: ducts then the cable pull; the pull is linked, the ducts are not yet.
  const wp = planning.createWorkPackage(construction('pm'), { wbsCode: 'SUB.CONF', title: 'Substation programme', indicativeDurationDays: 30 }).workPackageId;
  const [A100, A200] = planning.createTasks(construction('pm'), [{ activityCode: 'A100', name: 'Lay HV ducts in trench T1', workPackageId: wp, durationDays: 5 }, { activityCode: 'A200', name: 'Pull HV cable', workPackageId: wp, durationDays: 3 }]) as [string, string];
  planning.linkTasks(construction('pm'), [{ predecessorId: A100, successorId: A200, type: 'FS', lagDays: 0 } as never]);
  programme.linkActivities(construction('pm'), { packageId: ELE, scopeKey: 'ELE-PULL', taskIds: [A200] });

  // A minuted meeting with actions agreed and not yet recorded.
  const meetingId = meetings.openMeeting(construction('constructionManager'), { type: 'SUBCONTRACTOR', title: 'Coordination meeting 7', heldAt: new Date().toISOString(), location: 'Site office', chair: 'Priya Shah', attendees: [{ name: 'Priya Shah', organisation: 'Meridian', role: 'PM', attended: true }, { name: 'Kim Lowe', organisation: 'Voltline Electrical Ltd', role: 'Lead', attended: true }] }).meetingId;
  meetings.recordAgendaItem(construction('constructionManager'), meetingId, { subject: 'Duct route', discussion: 'Priya to issue the revised duct drawing to Voltline within a week. Kim to confirm the cable drum delivery date within five days.' });

  // A valuation from civils against its subcontract, linked to the package.
  const manager = platform.createUser({ tenantId: seed.tenantId, name: 'Comfort Adeyemi', email: `cm-${randomUUID().slice(0, 8)}@meridian.example`, roles: ['COMMERCIAL_MANAGER'] });
  const people = platform.users(seed.tenantId).map((user) => ({ id: user.id, status: user.status }));
  const draft = authority.prepareRegister(company('owner'), people, { delegations: [{ userId: seed.users.pm!.id, action: 'SUBCONTRACT_EXECUTION', currency: 'GBP', limitMinor: 1_000_000_00, effectiveFrom: '2026-01-01' }], matching: { quantityPercent: '0', pricePercent: '2', amountMinor: 0 }, reason: 'Subcontract execution for the conformance check' });
  authority.approveRegister(company('admin'), { version: draft.version, hash: draft.hash, note: 'Checked for the conformance check' });
  platform.ledger.commit({ eventType: 'SUBCONTRACT_ASSEMBLED', entity: { refType: 'Subcontract', refId: 'SC-CONFORMANCE' }, nextState: { id: 'SC-CONFORMANCE', projectId: project, reference: 'SC-CONF', valueMinor: 200_000_00, retentionPercent: 5, supplierPartyId: 'SUP-NORTHSTONE', status: 'ASSEMBLED' }, tenantId: seed.tenantId, projectId: project, actor: { refType: 'User', refId: seed.users.pm!.id }, source: 'WEB', correlationId: key() });
  procurement.executeSubcontract(construction('pm'), { subcontractId: 'SC-CONFORMANCE', signedDocumentHash: h('conformance-signed'), signatureMethod: 'E_SIGNATURE' });
  const cycle = cost.generatePaymentSchedule(construction('qs'), { contractId: 'SC-CONFORMANCE', startDate: '2026-06-01', cycles: 6, direction: 'DOWNSTREAM', terms: { applicationDayOfMonth: 25, paymentNoticeDays: 5, payLessNoticeDaysBeforeFinal: 7, finalDateDays: 30 } });
  payments.setContractProfile(construction('owner'), people, { contractId: 'SC-CONFORMANCE', jurisdiction: 'ENGLAND_WALES', contractVersion: 'NEC4 ECS', noticeIssuerId: manager.id, serviceChannel: 'EMAIL', recipient: 'Commercial manager, the subcontractor', retentionPercent: '5', reviewNote: 'Payment terms reviewed against the executed subcontract' });
  commercialLinks.linkCommitment(construction('pm'), CIV, { contractId: 'SC-CONFORMANCE' });
  const accounts = authOf(platform, platform.createUser({ tenantId: seed.tenantId, name: 'Northstone accounts', email: `ar-${randomUUID().slice(0, 8)}@northstone.example`, roles: ['SUPPLIER'], partyId: 'SUP-NORTHSTONE' }).id);
  const requestId = payments.intakeRequest(platform.context(accounts, project, { source: 'WEB' }), {
    documentType: 'INTERIM_APPLICATION', documentReference: 'NS-VAL-1', documentDate: new Date().toISOString().slice(0, 10), currency: 'GBP', document: { hash: h('conformance-valuation'), filename: 'ns-val-1.pdf' },
    contract: { contractId: 'SC-CONFORMANCE', cycleId: cycle.cycleId, cycleNumber: 1 },
    contractLines: [
      { category: 'WORK', description: 'HV ducting in trench T1, 60% complete', cumulativeMinor: 30_000_00 },
      { category: 'WORK', description: 'Draw pits at the changes of direction', cumulativeMinor: 8_000_00 },
    ],
  }, 'PORTAL', key()).id;

  // At handover: a switchroom package and the assets it put in.
  const OPS = make(handoverProject, 'Switchroom', 'OPS', 'Switchroom fit-out');
  packages.draftScope(handoverProject('pm'), OPS, { basedOn: 0, units: [
    { key: 'OPS-SWB', deliverable: 'Main LV switchboard', location: 'Switchroom', workType: 'INSTALL', acceptanceCriteria: ['Tested'] },
    { key: 'OPS-LIGHT', deliverable: 'Switchroom lighting', location: 'Switchroom', workType: 'INSTALL', acceptanceCriteria: ['Lux measured'] },
  ] });
  packages.issueScope(handoverProject('pm'), OPS);
  for (const [tag, description] of [['SWB-C1', 'Main LV switchboard, 1600 A'], ['LUM-C1', 'Switchroom luminaire bank']] as const) {
    handover.registerAsset(handoverProject('fm'), { assetTag: tag, description, assetClass: 'Electrical', manufacturer: 'Maker', modelNumber: 'M1', installedAt: '2026-11-01', location: 'Switchroom', expectedLifeYears: 25, replacementCostMinor: 100_00 });
  }

  // An agreed handover between the trades, with evidence submitted against it.
  const triageInterface = (): string => {
    const recorded = faces.recordInterface(construction('pm'), { reference: 'IF-CONF', title: 'Duct route ready for the cable pull', producer: { packageId: CIV, scopeKey: 'CIV-DUCT' }, receiver: { packageId: ELE, scopeKey: 'ELE-PULL' }, producerLead: 'Dan Hale', hostOwner: 'Priya Shah', criteria: ['Mandrel proven on every duct', 'Draw rope left in each duct'], dueAt: iso(3) }, key());
    faces.agreeInterface(platform.context(seed.users.pm!.auth, project, { source: 'WEB', expectedVersion: version('TradeInterface', recorded.interfaceId) }), recorded.interfaceId, { receiverLead: 'Kim Lowe' }, key());
    faces.submitInterfaceEvidence(construction('pm'), recorded.interfaceId, { note: 'Mandrel run complete on ducts 1 to 12', evidence: [{ hash: h('conformance-mandrel'), description: 'Mandrel log, ducts 1 to 12, all passed' }] }, key());
    return recorded.interfaceId;
  };
  // The next revision of civils: the duct run grows, the pits go.
  const reviseCivils = (): string => {
    packages.draftScope(construction('pm'), CIV, { basedOn: 1, units: [{ key: 'CIV-DUCT', deliverable: 'HV duct route, 140 m', location: 'Trench T1, grid A to E', workType: 'INSTALL', quantity: '140', unit: 'm', acceptanceCriteria: ['Mandrel proven on every duct'] }] });
    return CIV;
  };
  // Civils let to Northstone, with a snag standing in the way of closing it.
  const letCivils = (): string => {
    const at = (auth: AuthContext) => platform.context(auth, project, { source: 'WEB', expectedVersion: version('ScopePackage', CIV) });
    packages.transitionPackage(at(seed.users.pm!.auth), CIV, 'review', {}, key());
    packages.transitionPackage(at(authOf(platform, manager.id)), CIV, 'award', { supplierId: civils }, key());
    handover.raiseSnag(construction('constructionManager'), { location: 'Trench T1', description: 'Duct 4 end cap missing', costCode: 'CIV', responsibleTrade: 'Civils', photoHash: h('conformance-snag') });
    return CIV;
  };

  const once: Run = { who: 'pm', input: {}, on: 'CONSTRUCTION' };
  return {
    construction,
    handoverProject,
    prepare: (task) => {
      switch (task) {
        case 'INTERFACE_SUGGESTIONS':
        case 'OWNER_SUGGESTIONS':
        case 'EXCEPTION_SUMMARY':
        case 'SCHEDULE_IMPACT_DRAFT':
          return [once];
        case 'EVIDENCE_TRIAGE':
          return [{ ...once, input: { interfaceId: triageInterface() } }];
        case 'TENDER_SCOPE_EXTRACTION':
          return [{ ...once, input: { packageId: EAR } }];
        case 'WBS_ASSET_MATCHING':
          return [{ ...once, label: 'programme' }, { who: 'pm', input: { target: 'ASSETS' }, on: 'HANDOVER', label: 'assets' }];
        case 'VERSION_COMPARISON':
          return [{ ...once, input: { packageId: reviseCivils() } }];
        case 'CLOSEOUT_CHECKS':
          return [{ ...once, input: { packageId: letCivils() } }];
        case 'MINUTES_TO_ACTIONS':
          return [{ who: 'constructionManager', input: { meetingId }, on: 'CONSTRUCTION' }];
        case 'CLAIM_LINE_MATCHING':
          return [{ who: 'qs', input: { requestId }, on: 'CONSTRUCTION' }];
        default:
          return [];
      }
    },
    after: (task, run) => {
      // The link a person accepting the programme match would make, and the outside forecast that then slips it.
      if (task !== 'WBS_ASSET_MATCHING' || run.input.target === 'ASSETS') return;
      if (!platform.ledger.get({ refType: 'ScopeProgrammeLink', refId: `${CIV}:CIV-DUCT` })) programme.linkActivities(construction('pm'), { packageId: CIV, scopeKey: 'CIV-DUCT', taskIds: [A100] });
      programme.receiveInboxMessage(construction('pm'), { source: 'p6', messageId: `conformance-${randomUUID()}`, activityCode: 'A100', sourceVersion: 1, start: iso(1), finish: iso(60), logic: ['FS'] });
    },
  };
}
