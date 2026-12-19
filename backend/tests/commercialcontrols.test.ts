import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { createGateway } from '../src/api/gateway.ts';
import { hashEvidence } from '../src/core/canonical.ts';
import * as closeout from '../src/domain/commercialrisk/closeout.ts';
import * as dashboard from '../src/domain/commercialrisk/dashboard.ts';
import * as forecasts from '../src/domain/commercialrisk/forecasts.ts';
import * as intervention from '../src/domain/commercialrisk/intervention.ts';
import * as issues from '../src/domain/commercialrisk/issues.ts';
import { addBusinessDays } from '../src/engines/maths/constructionAct.ts';
import * as liquidity from '../src/domain/commercialrisk/liquidity.ts';
import * as metrics from '../src/domain/commercialrisk/metrics.ts';
import * as opportunity from '../src/domain/commercialrisk/opportunity.ts';
import * as registers from '../src/domain/commercialrisk/registers.ts';
import { recheck } from '../src/domain/commercialrisk/rules.ts';
import * as termination from '../src/domain/commercialrisk/termination.ts';
import * as pc from '../src/domain/practicalcompletion.ts';
import * as claims from '../src/engines/claims.ts';
import * as cost from '../src/engines/cost.ts';
import { issueTokens } from '../src/identity/auth.ts';
import { deliveries } from '../src/notifications/notify.ts';
import { entriesByCodePrefix } from '../src/notifications/outbox.ts';
import { sweepCommercialRisk } from '../src/ops/commercialrisk.ts';
import { Platform, type PlatformUser } from '../src/platform.ts';
import { authOf, seedDemoProject, type SeedResult } from '../src/seed.ts';
import { bareConstructionProject, throwsCode } from './helpers.ts';

/**
 * The specification's C10–C12 and its fixtures T04 and T12: warnings turned
 * into assigned actions closed only on proof, intervention levels and the
 * freeze, financial close-out after practical completion, termination
 * exposure, collections and the return on bid investment.
 */

let platform: Platform;
let seed: SeedResult;
let projectId: string;
let pm: PlatformUser;
let qs: PlatformUser;
let director: PlatformUser;
let otherDirector: PlatformUser;

const gbp = (pounds: number) => Math.round(pounds * 100);
const as = (user: PlatformUser, project = projectId) => platform.context(authOf(platform, user.id), project, { source: 'WEB' });
const company = (user: PlatformUser) => as(user, `${seed.tenantId}-governance`);
const people = () => platform.users(seed.tenantId).map((user) => ({ id: user.id, status: user.status }));
const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

async function liveProject(name: string): Promise<string> {
  const { projectId: id } = await bareConstructionProject(platform, seed, name);
  const contract = claims.createContract(platform.context(seed.users.qs!.auth, id, { source: 'WEB' }), {
    suite: 'NEC4',
    form: 'NEC4 ECC Option A',
    parties: [
      { role: 'CLIENT', partyId: 'CLIENT-CONTROLS', name: 'Controls Fixture Client' },
      { role: 'CONTRACTOR', partyId: 'CONTRACTOR-MERIDIAN', name: 'Meridian Infrastructure Group Ltd' },
    ],
    contractSumMinor: gbp(2_000_000),
    commencementDate: '2026-02-02',
    completionDate: '2027-08-13',
    liquidatedDamagesPerDayMinor: 100_000,
    ldCapPercent: 8,
    retentionPercent: 3,
    defectsLiabilityMonths: 12,
  });
  claims.executeContract(platform.context(seed.users.owner!.auth, id, { source: 'WEB' }), {
    contractId: contract.contractId,
    signedDocumentHash: 'c'.repeat(64),
    signatureMethod: 'DEED',
    executedOn: '2026-02-01',
  });
  return id;
}

before(async () => {
  platform = new Platform();
  seed = await seedDemoProject(platform);
  const user = (key: string) => platform.users(seed.tenantId).find((candidate) => candidate.id === seed.users[key]!.id)!;
  pm = user('pm');
  qs = user('qs');
  director = user('owner');
  otherDirector = platform.createUser({ tenantId: seed.tenantId, name: 'Finance Director', email: 'fd@controls.example', roles: ['OWNER'] });
  projectId = await liveProject('Controls Fixture');
});

describe('T04: termination exposure', () => {
  const hire = { monthlyMinor: gbp(25_000), termMonths: 24, noticeMonths: 0, terminationFeeMinor: 0, reliefs: [] as termination.Relief[], clientCoverageMinor: gbp(100_000) };

  it('£25k a month for 24 months, cancelled after six with no relief, leaves £450k and flags it unmatched', () => {
    const exposure = termination.exposureOf(hire, 6);
    assert.equal(exposure.committedMonths, 18);
    assert.equal(exposure.grossMinor, gbp(450_000));
    assert.equal(exposure.verifiedReliefMinor, 0);
    assert.equal(exposure.residualMinor, gbp(450_000));
    assert.equal(exposure.unmatched, true);
    assert.equal(exposure.unmatchedMinor, gbp(350_000));
  });

  it('counts only verified relief inside the committed months, and never more than the gross', () => {
    const relief = (verified: boolean, fromMonth: number, toMonth: number, amount: number): termination.Relief => ({ description: 'Re-hire to another job', fromMonth, toMonth, amountMinor: gbp(amount), verified, ...(verified ? { evidence: 'Signed re-hire order' } : {}) });
    const exposure = termination.exposureOf({ ...hire, reliefs: [relief(true, 6, 12, 100_000), relief(false, 12, 18, 80_000), relief(true, 0, 4, 50_000)] }, 6);
    assert.equal(exposure.verifiedReliefMinor, gbp(100_000), 'unverified relief and relief before the cancellation do not count');
    assert.equal(exposure.unverifiedReliefMinor, gbp(80_000));
    assert.equal(exposure.residualMinor, gbp(350_000));
    assert.equal(termination.exposureOf({ ...hire, reliefs: [relief(true, 6, 24, 999_999)] }, 6).residualMinor, 0);
  });

  it('a break with notice ends the commitment, and a fee is added', () => {
    const exposure = termination.exposureOf({ ...hire, earliestBreakMonth: 12, noticeMonths: 3, terminationFeeMinor: gbp(10_000) }, 6);
    assert.equal(exposure.committedMonths, 6, 'committed to the break at month 12, which is later than six plus three months’ notice');
    assert.equal(exposure.grossMinor, gbp(160_000));
  });

  it('records obligations on the project, refuses overlapping relief and waits for finance on a principal one', () => {
    const base = { supplier: 'Lift Hire Ltd', description: 'Two tower cranes on a fixed 24-month hire', mode: 'PRINCIPAL' as const, monthlyMinor: gbp(25_000), startsOn: day(-200), termMonths: 24, clientCoverageMinor: gbp(100_000), clientCoverageBasis: 'Clause 90.4: the client pays demobilisation only' };
    throwsCode(
      () =>
        termination.recordObligation(as(qs), {
          ...base,
          reliefs: [
            { description: 'Re-hire A', fromMonth: 6, toMonth: 12, amountMinor: 1, verified: false },
            { description: 'Re-hire B', fromMonth: 10, toMonth: 14, amountMinor: 1, verified: false },
          ],
        }),
      'RELIEF_OVERLAPS',
    );
    throwsCode(() => termination.recordObligation(as(qs), { ...base, reliefs: [{ description: 'Verified without proof', fromMonth: 6, toMonth: 12, amountMinor: 1, verified: true }] }), 'FIELD_INVALID');
    const recorded = termination.recordObligation(as(qs), base);
    const register = termination.terminationRegister(as(qs), 6);
    const entry = register.obligations.find((item) => item.id === recorded.id)!;
    assert.equal(entry.exposure.residualMinor, gbp(450_000));
    assert.equal(entry.awaitingFinance, true);
    assert.equal(register.totals.unmatched >= 1, true);
    throwsCode(() => termination.classifyObligation(as(qs), recorded.id, { treatment: 'AGENT', note: 'Agent for the client on the hire.' }), 'ACCESS_DENIED');
    const classified = termination.classifyObligation(as(director), recorded.id, { treatment: 'PRINCIPAL', note: 'We contract in our own name and bear the hire risk.' });
    assert.equal(classified.classification?.treatment, 'PRINCIPAL');
    assert.equal(termination.terminationRegister(as(qs), 6).obligations.find((item) => item.id === recorded.id)!.awaitingFinance, false);
  });
});

describe('issues: closed on proof, never on acknowledgement', () => {
  it('a standard issue closes with its proof', () => {
    const issue = issues.raiseIssue(company(director), { title: 'Chase the overdue certificate', severity: 'STANDARD', ownerId: qs.id, amountAtRiskMinor: gbp(40_000), action: 'Issue the payee default notice and chase the client.', dueDate: day(5) }, people());
    assert.equal(issue.status, 'OPEN');
    throwsCode(() => issues.resolveIssue(company(qs), issue.id, { proof: 'ok' }, (entry) => recheck(company(qs), entry)), 'FIELD_INVALID');
    const closed = issues.resolveIssue(company(qs), issue.id, { proof: 'Paid in full on the 14th: remittance REM-2231.' }, (entry) => recheck(company(qs), entry));
    assert.equal(closed.status, 'CLOSED');
  });

  it('a serious issue waits for somebody else to confirm it', () => {
    const issue = issues.raiseIssue(company(director), { title: 'Bond expiring before completion', severity: 'SERIOUS', ownerId: director.id, amountAtRiskMinor: gbp(200_000), action: 'Agree an extension with the surety before the expiry date.', dueDate: day(10) }, people());
    const resolved = issues.resolveIssue(company(director), issue.id, { proof: 'Surety extension letter SX-11 received.' }, (entry) => recheck(company(director), entry));
    assert.equal(resolved.status, 'AWAITING_CONFIRMATION');
    throwsCode(() => issues.confirmIssue(company(director), issue.id, { note: 'I recorded it, I confirm it.' }), 'CONFIRMATION_NOT_INDEPENDENT');
    const confirmed = issues.confirmIssue(company(otherDirector), issue.id, { note: 'Extension letter checked against the bond wording.' });
    assert.equal(confirmed.status, 'CLOSED');
  });

  it('an issue raised from a rule stays open while the rule still fails', () => {
    const issue = issues.raiseIssue(company(director), { projectId, title: 'Close out the financial record', severity: 'STANDARD', ownerId: qs.id, amountAtRiskMinor: 0, action: 'Settle what keeps the record open and close it.', dueDate: day(30), rule: 'C12_CLOSEOUT' }, people());
    throwsCode(() => issues.resolveIssue(company(qs), issue.id, { proof: 'Everything is settled, honestly.' }, (entry) => recheck(company(qs), entry)), 'RECALCULATION_FAILS');
    assert.equal(issues.issues(company(qs)).find((entry) => entry.id === issue.id)!.status, 'OPEN');
  });

  it('refuses an owner who is not an active person here', () => {
    throwsCode(() => issues.raiseIssue(company(director), { title: 'Nobody owns this', severity: 'STANDARD', ownerId: 'someone-else', amountAtRiskMinor: 0, action: 'An action with nobody to do it.', dueDate: day(1) }, people()), 'FIELD_INVALID');
  });
});

describe('intervention levels', () => {
  it('level 2 assigns a recovery plan within five working days, and refuses a freeze', () => {
    throwsCode(() => intervention.declareIntervention(company(director), { level: 2, reason: 'Margin down three points on the ground works package.', ownerId: pm.id, amountAtRiskMinor: gbp(60_000), freeze: true }, people()), 'FREEZE_NOT_AVAILABLE');
    const { intervention: declared, issues: raised } = intervention.declareIntervention(company(director), { level: 2, projectId, reason: 'Margin down three points on the ground works package.', ownerId: pm.id, amountAtRiskMinor: gbp(60_000) }, people());
    assert.equal(raised.length, 1);
    assert.equal(raised[0]!.title, 'Recovery plan');
    // Five working days on the England and Wales calendar the platform keeps —
    // over Christmas that is more than nine calendar days, so the bound is the rule itself.
    assert.equal(raised[0]!.dueDate, addBusinessDays(day(0), 5), `due ${raised[0]!.dueDate}`);
    assert.ok(raised[0]!.dueDate > day(4), `due ${raised[0]!.dueDate}`);
    assert.equal(declared.freeze, null);
    throwsCode(() => intervention.declareIntervention(company(qs), { level: 2, reason: 'A QS cannot declare an intervention.', ownerId: pm.id, amountAtRiskMinor: 0 }, people()), 'ACCESS_DENIED');
  });

  it('level 3 freezes new funding releases but leaves the record otherwise usable', () => {
    const { intervention: declared, issues: raised } = intervention.declareIntervention(company(director), { level: 3, reason: 'Forecast cash deficit in week nine on the current portfolio.', ownerId: director.id, amountAtRiskMinor: gbp(500_000), freeze: true }, people());
    assert.deepEqual(raised.map((issue) => issue.title), ['Recovery plan', 'Director review within 24 hours']);
    assert.equal(raised[1]!.dueDate, day(1));
    const position = intervention.interventions(company(director)).find((entry) => entry.id === declared.id)!;
    assert.equal(position.dailyForecast?.required, true);
    assert.equal(intervention.activeFreezes(company(director)).length >= 1, true);

    // Any tender's release evaluation now carries the freeze as a failing check.
    const tender = platform.context(authOf(platform, director.id), projectId, { source: 'WEB' });
    const evaluation = liquidity.releaseEvaluationOf(tender);
    assert.notEqual(evaluation.status, 'PASS');
    assert.ok(evaluation.checks.some((check) => check.rule === 'C11_FREEZE' && !check.passed));

    throwsCode(() => intervention.closeIntervention(company(director), declared.id, { note: 'Closing with actions open.' }), 'INTERVENTION_ACTIONS_OPEN');
    const lifted = intervention.setFreeze(company(otherDirector), declared.id, { frozen: false, reason: 'Facility extended; releases may resume.' });
    assert.equal(lifted.freeze, null);
    assert.deepEqual(lifted.freezeHistory.map((entry) => entry.action), ['FROZEN', 'LIFTED']);
    for (const issue of raised) issues.resolveIssue(company(director), issue.id, { proof: 'Minutes of the board meeting, item 4.' }, (entry) => recheck(company(director), entry));
    for (const issue of raised) issues.confirmIssue(company(otherDirector), issue.id, { note: 'Minutes read and agreed as a true record.' });
    assert.equal(intervention.closeIntervention(company(director), declared.id, { note: 'Recovery plan adopted and the deficit closed.' }).status, 'CLOSED');
  });

  it('level 4 opens professional advice and creditor impact, closed only once each is recorded', () => {
    const { intervention: declared, issues: raised } = intervention.declareIntervention(company(director), { level: 4, reason: 'Cannot meet the March payroll and two supplier runs on the forecast.', ownerId: director.id, amountAtRiskMinor: gbp(900_000) }, people());
    const advice = raised.find((issue) => issue.rule === 'C11_ADVICE')!;
    const creditors = raised.find((issue) => issue.rule === 'C11_CREDITOR_IMPACT')!;
    assert.equal(advice.dueDate, day(0));
    throwsCode(() => issues.resolveIssue(company(director), advice.id, { proof: 'We spoke to somebody about it.' }, (entry) => recheck(company(director), entry)), 'RECALCULATION_FAILS');
    intervention.recordAdvice(company(director), declared.id, { adviser: 'A. Practitioner, licensed insolvency practitioner', summary: 'Trading may continue while the forecast shows creditors paid as they fall due; review weekly.' });
    assert.equal(issues.resolveIssue(company(director), advice.id, { proof: 'Engagement letter and advice note on file.' }, (entry) => recheck(company(director), entry)).status, 'AWAITING_CONFIRMATION');
    throwsCode(() => issues.resolveIssue(company(director), creditors.id, { proof: 'Listed them all in my head.' }, (entry) => recheck(company(director), entry)), 'RECALCULATION_FAILS');
    intervention.recordCreditorImpact(company(director), declared.id, { creditors: [{ name: 'Steel Supplies Ltd', owedMinor: gbp(120_000), dueDate: day(20), impact: 'Their largest account; a delay stops their own payroll.' }], note: 'From the aged creditors report of today.' });
    assert.equal(issues.resolveIssue(company(director), creditors.id, { proof: 'Aged creditors report attached to the record.' }, (entry) => recheck(company(director), entry)).status, 'AWAITING_CONFIRMATION');
  });

  it('recommends a level from the dashboard and never declares one', () => {
    const view = dashboard.buildDashboard(company(director));
    const suggestion = intervention.recommendedLevel(view);
    assert.ok(suggestion.level === null || suggestion.level === 2 || suggestion.level === 3);
    assert.equal(intervention.recommendedLevel({ ...view, escalation: { ...view.escalation, required: true, detail: 'Deficit of 1.' } }).level, 3);
  });
});

describe('T12: close-out keeps the financial record open', () => {
  let completedProject: string;

  before(async () => {
    // The demo project: it has certificates with retention withheld. Certify
    // practical completion, leave a defect open and a performance bond live.
    completedProject = seed.projectId;
    const owner = platform.context(seed.users.owner!.auth, completedProject, { source: 'WEB' });
    for (const record of platform.ledger.list(completedProject, 'ContractClause')) {
      pc.validateContractClause(owner, record.refId, { agrees: true, note: 'Checked against the executed contract; the period and reference are as extracted.', validatedBy: 'A. Reviewer' });
    }
    pc.issueCompletionCertificate(owner, {
      reference: 'PC-T12',
      kind: 'PRACTICAL',
      scopeBoundary: 'The whole of the works described in the contract, excluding nothing.',
      completionDate: day(-10),
      authority: 'Contract administrator under clause 2.30',
      decidedBy: 'A. Administrator',
      evidenceHash: hashEvidence('completion-t12'),
      periods: [
        { key: 'POSSESSION', periodDays: 0, ruleSource: 'Clause 2.30' },
        { key: 'INSURANCE_TRANSFER', periodDays: 0, ruleSource: 'Clause 6.8' },
        { key: 'LIQUIDATED_DAMAGES_END', periodDays: 0, ruleSource: 'Clause 2.32' },
        { key: 'DEFECTS_PERIOD_END', periodDays: 365, ruleSource: 'Clause 2.38' },
        { key: 'RETENTION_FIRST_RELEASE', periodDays: 0, ruleSource: 'Clause 4.20.1' },
        { key: 'RETENTION_FINAL_RELEASE', periodDays: 365, ruleSource: 'Clause 4.20.2' },
      ],
    });
    registers.recordLiability(company(director), { projectId: completedProject, source: 'DEFECT', description: 'Leaking roof outlet over the plant room', estimatedCostMinor: gbp(18_000), recognised: true });
    registers.recordBond(company(director), { kind: 'PERFORMANCE_BOND', reference: 'PB-T12', projectId: completedProject, beneficiary: 'The client', issuer: 'Surety plc', amountMinor: gbp(250_000), issuedOn: '2026-01-10', expiresOn: day(300) });
  });

  it('lists every reason the record stays open', () => {
    const position = closeout.closeoutPosition(as(director, completedProject));
    assert.equal(position.status, 'OPEN');
    assert.equal(position.completedOn, day(-10));
    const kinds = new Set(position.blockers.map((blocker) => blocker.kind));
    for (const kind of ['LIABILITIES', 'CLIENT_RETENTION', 'BONDS', 'FINAL_ACCOUNT'] as const) assert.ok(kinds.has(kind), `${kind} missing from ${[...kinds].join(', ')}`);
    assert.equal(position.closable, false);
  });

  it('refuses closure while any of it stands, and a QS cannot close it at all', () => {
    throwsCode(() => closeout.closeFinancialRecord(as(director, completedProject), { settlementReference: 'FA-001', note: 'Closing it although the retention is still held.' }), 'CLOSEOUT_BLOCKED');
    throwsCode(() => closeout.closeFinancialRecord(as(qs, completedProject), { settlementReference: 'FA-001', note: 'A QS closing the financial record of the project.' }), 'ACCESS_DENIED');
  });

  it('a project without practical completion has not started close-out', () => {
    const position = closeout.closeoutPosition(as(director));
    assert.equal(position.status, 'NOT_STARTED');
    assert.ok(position.blockers.some((blocker) => blocker.kind === 'NO_COMPLETION'));
  });

  it('the sweep reminds the directors once a week, with why', async () => {
    const before = deliveries(platform, seed.tenantId, 2000).filter((entry) => entry.code === 'commercial.closeout_open').length;
    const first = await sweepCommercialRisk(platform);
    assert.ok(first.closeoutReminders >= 1);
    const sent = deliveries(platform, seed.tenantId, 2000).filter((entry) => entry.code === 'commercial.closeout_open');
    assert.ok(sent.length > before);
    const marked = entriesByCodePrefix(platform, 'commercial.closeout_open', 100).find((entry) => String(entry.payload.closeoutMark ?? '').startsWith(completedProject));
    assert.match(String(marked?.payload.detail ?? ''), /[Rr]etention/);
    const second = await sweepCommercialRisk(platform);
    assert.equal(second.closeoutReminders, 0, 'once a week, not every sweep');
    assert.ok(closeout.openCloseouts(company(director)).some((entry) => entry.projectId === completedProject));
  });

  it('closes on a clean record and reopens only with a named claim', async () => {
    // A project of its own with nothing owed, held or exposed — except the final account, settled here.
    const clean = await liveProject('Close-out Fixture');
    const owner = platform.context(seed.users.owner!.auth, clean, { source: 'WEB' });
    // The contract pack the completion certificate derives its dates from, read and checked as on any project.
    const contractId = platform.ledger.list(clean, 'Contract')[0]!.refId;
    await claims.extractContractIntelligence(platform.context(seed.users.qs!.auth, clean, { source: 'WEB' }), { contractId, contractText: 'NEC4 ECC Option A with the standard secondary options.', documentHash: hashEvidence('close-out-contract') });
    for (const record of platform.ledger.list(clean, 'ContractClause')) {
      pc.validateContractClause(owner, record.refId, { agrees: true, note: 'Checked against the executed contract; the period and reference are as extracted.', validatedBy: 'A. Reviewer' });
    }
    pc.issueCompletionCertificate(owner, {
      reference: 'PC-CLEAN',
      kind: 'PRACTICAL',
      scopeBoundary: 'The whole of the works described in the contract, excluding nothing.',
      completionDate: day(-30),
      authority: 'Contract administrator under clause 2.30',
      decidedBy: 'A. Administrator',
      evidenceHash: hashEvidence('completion-clean'),
      periods: [
        { key: 'POSSESSION', periodDays: 0, ruleSource: 'Clause 2.30' },
        { key: 'INSURANCE_TRANSFER', periodDays: 0, ruleSource: 'Clause 6.8' },
        { key: 'LIQUIDATED_DAMAGES_END', periodDays: 0, ruleSource: 'Clause 2.32' },
        { key: 'DEFECTS_PERIOD_END', periodDays: 0, ruleSource: 'Clause 2.38' },
        { key: 'RETENTION_FIRST_RELEASE', periodDays: 0, ruleSource: 'Clause 4.20.1' },
        { key: 'RETENTION_FINAL_RELEASE', periodDays: 0, ruleSource: 'Clause 4.20.2' },
      ],
    });
    const blockers = closeout.closeoutPosition(as(director, clean)).blockers;
    assert.deepEqual(blockers.map((blocker) => blocker.kind), ['FINAL_ACCOUNT'], JSON.stringify(blockers));
    // Agreeing the final account goes through the value chain, as the module that owns it requires.
    const { recordValue } = await import('../src/domain/valuechain.ts');
    for (const [stage, who] of [['SUBMITTED', qs], ['ASSESSED', qs], ['AGREED', director], ['PAID', director]] as const) {
      recordValue(as(who, clean), { subjectType: 'FINAL_ACCOUNT', subjectRef: 'FA-CLEAN', title: 'Final account', stage, amountMinor: gbp(2_000_000), basis: 'The final account as agreed with the client on the last valuation.', by: who.name });
    }
    pc.agreeFinalAccount(as(director, clean), { subjectRef: 'FA-CLEAN', agreedBy: 'Client QS', forContractor: 'Commercial Director', note: 'Agreed at the contract sum; no claims outstanding either way.' });
    const ready = closeout.closeoutPosition(as(director, clean));
    assert.deepEqual(ready.blockers, []);
    assert.equal(ready.closable, true);
    const closed = closeout.closeFinancialRecord(as(director, clean), { settlementReference: 'FA-CLEAN', note: 'Final account agreed and paid; nothing held or live.' });
    assert.equal(closed.status, 'CLOSED');
    throwsCode(() => closeout.closeFinancialRecord(as(director, clean), { settlementReference: 'FA-CLEAN', note: 'Closing it a second time over.' }), 'RECORD_ALREADY_CLOSED');
    throwsCode(() => closeout.reopenFinancialRecord(as(director, clean), { claimReference: 'CL', reason: 'short' }), 'FIELD_INVALID');
    const reopened = closeout.reopenFinancialRecord(as(director, clean), { claimReference: 'CLAIM-77', reason: 'Latent defect claim received from the client’s insurer.' });
    assert.equal(reopened.status, 'OPEN');
    assert.deepEqual(reopened.history.map((entry) => entry.action), ['CLOSED', 'REOPENED']);
  });
});

describe('C10: collections and the return on bid investment', () => {
  it('measures settled against due for the cohort, with disputed and overdue apart', async () => {
    const own = new Platform();
    const ownSeed = await seedDemoProject(own);
    const ctx = (who: string) => own.context(ownSeed.users[who]!.auth, ownSeed.projectId);
    const cycle = own.ledger.list(ownSeed.projectId, 'PaymentCycle').find((record) => record.state.direction !== 'DOWNSTREAM')!;
    const application = cost.submitApplication(ctx('qs'), { cycleId: cycle.refId, cycleNumber: 9, grossValuationMinor: gbp(100_000), variationsIncludedMinor: 0, previouslyCertifiedMinor: 0, retentionMinor: 0, supportingEvidenceHash: hashEvidence('collections-application') });
    const certificate = cost.certifyApplication(ctx('owner'), { applicationId: application.applicationId, certifiedMinor: application.netAppliedMinor, retentionMinor: 0, issuedDate: '2026-12-01', certificateHash: hashEvidence('collections-certificate') });
    const state = own.ledger.get({ refType: 'PaymentCertificate', refId: certificate.certificateId })!.state;
    const finalDate = String(state.finalDateForPayment);
    const governance = own.context(ownSeed.users.owner!.auth, `${ownSeed.tenantId}-governance`);

    const beforePaying = metrics.collectionsOf(governance, finalDate);
    cost.postPayment(ctx('owner'), { certificateId: certificate.certificateId, amountMinor: Math.round(application.netAppliedMinor / 2), paidDate: finalDate, reference: 'REM-1' });
    const afterPaying = metrics.collectionsOf(governance, finalDate);
    assert.equal(afterPaying.settledMinor - beforePaying.settledMinor, Math.round(application.netAppliedMinor / 2));
    assert.equal(afterPaying.dueMinor, beforePaying.dueMinor);

    const nextDay = new Date(Date.parse(`${finalDate}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
    const late = metrics.collectionsOf(governance, nextDay);
    assert.ok(late.overdueMinor >= application.netAppliedMinor - Math.round(application.netAppliedMinor / 2), 'the unpaid half is overdue the day after its final date');
    assert.ok(late.percent !== null && late.percent < 100);
  });

  it('shows N/A, not 100%, when nothing was due', () => {
    const empty = metrics.collectionsOf(company(director), '1990-01-01');
    assert.equal(empty.percent, null);
    assert.equal(empty.measured, false);
  });

  it('judges meeting the target exactly as green', () => {
    const threshold = { amber: 95, red: 85, calibratedBy: 'published default' };
    assert.equal(dashboard.judge('collections', 95, threshold), 'GREEN');
    assert.equal(dashboard.judge('collections', 94.9, threshold), 'AMBER');
    assert.equal(dashboard.judge('collections', 84, threshold), 'RED');
    assert.equal(dashboard.judge('bidReturn', 3, { amber: 3, red: 0, calibratedBy: 'published default' }), 'GREEN');
    assert.equal(dashboard.judge('bidReturn', -0.5, { amber: 3, red: 0, calibratedBy: 'published default' }), 'RED');
  });

  it('counts every bid’s spend and a won project’s reported contribution, by cohort', async () => {
    const won = await liveProject('Bid Return Fixture');
    opportunity.recordBidCost(as(qs, won), { amountMinor: gbp(20_000), description: 'Estimating team, four weeks', incurredOn: '2026-03-01' });
    const unmeasured = metrics.bidReturnOf(company(director)).cohorts.find((cohort) => cohort.cohort === '2026')!;
    assert.equal(unmeasured.returnMultiple, null, 'a won project with no reported forecast is not measured short');
    assert.match(unmeasured.notMeasuredBecause ?? '', /Bid Return Fixture/);

    forecasts.submitForecast(as(pm, won), { basis: 'OPERATIONAL', finalValueMinor: gbp(2_000_000), finalCostMinor: gbp(1_900_000), rationale: 'Programme holding; the ground works are complete.' });
    forecasts.submitForecast(as(qs, won), { basis: 'COMMERCIAL', finalValueMinor: gbp(2_000_000), finalCostMinor: gbp(1_900_000), rationale: 'The final accounts agree with the operational view.' });
    const reported = forecasts.forecastPosition(as(qs, won)).reported;
    assert.ok(reported, 'the two forecasts agree, so the commercial one is reported');
    const fixture = metrics.bidReturnOf(company(director)).cohorts.find((entry) => entry.cohort === '2026')!;
    assert.equal(fixture.notMeasuredBecause, undefined);
    assert.equal(fixture.contributionMinor, reported.profitMinor);
    assert.equal(fixture.bidSpendMinor, gbp(20_000));
    assert.equal(fixture.won, 1);
    // (£100,000 − £20,000) ÷ £20,000 = 4× — above the 3× target.
    assert.equal(fixture.returnMultiple, 4);
    assert.equal(metrics.bidReturnOf(company(director)).cashReturn.measured, false);
  });

  it('puts both on the company dashboard', () => {
    const view = dashboard.dashboard(company(director));
    assert.ok(view.company.some((reading) => reading.key === 'collections'));
    assert.ok(view.company.some((reading) => reading.key === 'bidReturn'));
    assert.ok(view.collections && view.bidReturn);
  });
});

describe('over the API', () => {
  let server: Server;
  let base: string;
  let token: string;
  let qsToken: string;

  before(async () => {
    server = createGateway(platform);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const address = server.address();
    base = `http://127.0.0.1:${typeof address === 'object' && address ? address.port : 0}`;
    token = issueTokens(authOf(platform, director.id)).accessToken;
    qsToken = issueTokens(authOf(platform, qs.id)).accessToken;
  });
  after(() => new Promise<void>((resolve) => server.close(() => resolve())));

  const call = (method: string, path: string, body?: unknown, bearer = token) =>
    fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${bearer}`, 'content-type': 'application/json', 'idempotency-key': `k-${Math.random()}` }, ...(body ? { body: JSON.stringify(body) } : {}) });

  it('declares a level 3 intervention and tells the directors by a mandatory notice', async () => {
    const before = deliveries(platform, seed.tenantId, 2000).filter((entry) => entry.code === 'commercial.intervention').length;
    const response = await call('POST', '/v1/commercial-risk/interventions', { level: 3, reason: 'Two receivables over sixty days late on the largest client.', ownerId: director.id, amountAtRiskMinor: gbp(300_000) });
    assert.equal(response.status, 201, await response.clone().text());
    const payload = (await response.json()) as { directorsTold: number; issues: unknown[] };
    assert.ok(payload.directorsTold >= 1);
    assert.equal(payload.issues.length, 2);
    assert.ok(deliveries(platform, seed.tenantId, 2000).filter((entry) => entry.code === 'commercial.intervention').length > before);
    const listed = (await (await call('GET', '/v1/commercial-risk/interventions')).json()) as { interventions: unknown[]; recommendation: { level: number | null } };
    assert.ok(listed.interventions.length >= 1);
    assert.ok('level' in listed.recommendation);
  });

  it('resolves an issue at the specification’s path and keeps the QS from declaring', async () => {
    const raised = (await (await call('POST', '/v1/commercial-risk/issues', { title: 'Chase the late valuation', severity: 'STANDARD', ownerId: qs.id, amountAtRiskMinor: 0, action: 'Chase the client for the valuation response.', dueDate: day(3) })).json()) as { id: string };
    const resolved = await call('POST', `/v1/commercial-risk/issues/${raised.id}/resolve`, { proof: 'Valuation response received, ref VR-19.' }, qsToken);
    assert.equal(resolved.status, 201, await resolved.clone().text());
    assert.equal(((await resolved.json()) as { status: string }).status, 'CLOSED');
    const refused = await call('POST', '/v1/commercial-risk/interventions', { level: 2, reason: 'A QS trying to declare an intervention.', ownerId: qs.id, amountAtRiskMinor: 0 }, qsToken);
    assert.equal(refused.status, 403);
  });

  it('reads close-out and termination exposure for a project', async () => {
    const closeoutResponse = await call('GET', `/v1/projects/${projectId}/financial-closeout`);
    assert.equal(closeoutResponse.status, 200);
    const register = await call('GET', `/v1/projects/${projectId}/termination-obligations?cancelAfterMonths=6`);
    assert.equal(register.status, 200);
    const body = (await register.json()) as { cancelAfterMonths: number; totals: { residualMinor: number } };
    assert.equal(body.cancelAfterMonths, 6);
    assert.ok(body.totals.residualMinor >= gbp(450_000));
  });
});
