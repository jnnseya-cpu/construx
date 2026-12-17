import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { Server } from 'node:http';
import { after, before, describe, it } from 'node:test';
import { createGateway } from '../src/api/gateway.ts';
import * as financeAgents from '../src/agents/finance.ts';
import * as agentRuntime from '../src/agents/runtime.ts';
import * as bank from '../src/domain/finance/bank.ts';
import * as close from '../src/domain/finance/close.ts';
import * as closeReview from '../src/domain/finance/closereview.ts';
import * as common from '../src/domain/finance/common.ts';
import * as corptax from '../src/domain/finance/corptax.ts';
import * as ledger from '../src/domain/finance/ledger.ts';
import * as obligations from '../src/domain/finance/obligations.ts';
import * as pack from '../src/domain/finance/pack.ts';
import * as invitation from '../src/domain/invitation.ts';
import * as setup from '../src/domain/finance/setup.ts';
import type { EngineContext } from '../src/engines/context.ts';
import { issueTokens } from '../src/identity/auth.ts';
import { Platform, type PlatformUser } from '../src/platform.ts';
import { authOf, seedDemoProject, type SeedResult } from '../src/seed.ts';
import { throwsCode } from './helpers.ts';

/**
 * The year end (specification §13): twelve months closed through the gates
 * C01–C11, the corporation tax computation and the technical review that C11
 * asks for, then the statutory pack — generated from the closed year,
 * documents attached by hash, reviewed, approved, ready to file (C12) and
 * recorded as filed outside CONSTRUX — and the calendar that follows it.
 */

let platform: Platform;
let seed: SeedResult;
let controller: PlatformUser;
let accountant: PlatformUser;
let director: PlatformUser;
let taxer: PlatformUser;
const FIRST = '2025-05-01';
const YEAR_END = '2026-04-30';
const books = (user: PlatformUser, version?: number): EngineContext =>
  platform.context(authOf(platform, user.id), `${seed.tenantId}-governance`, { source: 'WEB', ...(version === undefined ? {} : { expectedVersion: version }) });
const versionOf = (type: string, id: string) => platform.ledger.get({ refType: type, refId: `${seed.tenantId}/${id}` })!.version;
const sha = (text: string) => createHash('sha256').update(text).digest('hex');
let keys = 0;

function postManual(input: ledger.ProposeInput): ledger.FinanceJournal {
  const proposed = ledger.propose(books(controller), input, `close-test-${++keys}`);
  ledger.approve(books(accountant, ledger.journalOf(books(controller), proposed.id)!.version), proposed.id, { contentHash: proposed.contentHash });
  return ledger.post(books(controller, ledger.journalOf(books(controller), proposed.id)!.version), proposed.id, { contentHash: proposed.contentHash });
}
const cash = (date: string, account: string, amountMinor: number, narrative: string) =>
  postManual({ kind: 'MANUAL', accountingDate: date, narrative, evidenceNote: 'Bank statement', lines: amountMinor > 0 ? [{ account: '1000', debitMinor: amountMinor }, { account, creditMinor: amountMinor }] : [{ account, debitMinor: -amountMinor }, { account: '1000', creditMinor: -amountMinor }] });

const blockedIds = (periodId: string) => close.periodGates(books(director), periodId).gates.filter((gate) => gate.status === 'BLOCKED').map((gate) => gate.id);
function review(periodId: string) {
  const figures = closeReview.reviewFigures(books(director), periodId);
  return closeReview.recordCloseReview(books(director), periodId, { kind: 'MANAGEMENT', trialBalanceHash: figures.trialBalanceHash, notes: { performance: 'Consultancy income against overheads', cashAndGoingConcern: 'Cash in hand exceeds a year of overheads', adjustments: 'None beyond the month’s postings' } });
}
function closePeriod(periodId: string) {
  const period = () => versionOf(setup.PERIOD, periodId);
  close.softClose(books(controller, period()), periodId, {});
  return close.hardClose(books(director, period()), periodId, { note: 'Gates passed and reviewed' });
}

before(async () => {
  platform = new Platform();
  seed = await seedDemoProject(platform);
  const operator = platform.createOperator({ name: 'Ops', email: 'ops-close@construx.example' });
  platform.setModuleGrant({ moduleId: 'FINANCE', tenantId: seed.tenantId, status: 'ACTIVE', reason: 'Year-end tests', decidedBy: operator.id });
  const make = (name: string, email: string, roles: PlatformUser['roles']) => platform.createUser({ tenantId: seed.tenantId, name, email, roles });
  controller = make('Financial Controller', 'fc@close.example', ['COMMERCIAL_MANAGER']);
  accountant = make('External Accountant', 'acc@close.example', ['COMMERCIAL_MANAGER']);
  director = make('Finance Director', 'fd@close.example', ['OWNER']);
  taxer = make('Tax Manager', 'tax@close.example', ['COMMERCIAL_MANAGER']);
  const named = platform.users(seed.tenantId).map((user) => ({ id: user.id, name: user.name, roles: user.roles, status: user.status }));
  const owner = platform.users(seed.tenantId).find((user) => user.id === seed.users.owner!.id)!;
  const grant = (user: PlatformUser, fn: common.FinanceFunction) => common.grantFunction(books(owner), { userId: user.id, function: fn, reason: 'Year-end tests' }, named);
  grant(controller, 'CONTROLLER');
  grant(accountant, 'ACCOUNTANT');
  grant(director, 'DIRECTOR');
  grant(taxer, 'TAX');
  setup.setUp(books(controller), { legalName: 'Meridian Infrastructure Group Ltd', companyNumber: '01234567', firstYearStart: FIRST, framework: 'FRS102_1A' });
  setup.activate(books(director), { note: 'New company, no opening balances', newCompanyNoOpeningBalances: true }, false);
  cash('2025-05-02', '3000', 50_000_00, 'Share capital paid in');
  cash('2025-06-10', '4020', 30_000_00, 'Consultancy fee received');
  cash('2025-07-15', '6010', -8_000_00, 'Office rent for the year');
});

describe('the month-end gates', () => {
  it('lists C01 to C11 and blocks on what the books lack: a statement, the reconciliation, the review', () => {
    const { gates } = close.periodGates(books(director), 'FY202505-P01');
    assert.deepEqual(gates.map((gate) => gate.id), ['C01', 'C02', 'C03', 'C04', 'C05', 'C06', 'C07', 'C08', 'C08-S', 'C09', 'C10', 'C11']);
    assert.deepEqual(blockedIds('FY202505-P01'), ['C01', 'C02', 'C10']);
    assert.match(gates.find((gate) => gate.id === 'C11')!.detail, /Not the last period/);
  });

  it('passes C01 and C02 once the statement is in, matched and signed off by somebody other than the importer', () => {
    const statement = bank.importStatement(books(controller), {
      account: '1000', fromDate: FIRST, statementDate: YEAR_END, openingBalanceMinor: 0, closingBalanceMinor: 72_000_00,
      lines: [
        { date: '2025-05-02', description: 'Share capital', amountMinor: 50_000_00 },
        { date: '2025-06-10', description: 'Client fee', amountMinor: 30_000_00 },
        { date: '2025-07-15', description: 'Rent', amountMinor: -8_000_00 },
      ],
    });
    assert.equal(bank.autoMatch(books(controller), statement.id).left, 0);
    const paper = bank.reconciliationWorkpaper(books(accountant), statement.id);
    assert.equal(paper.reconciled, true);
    throwsCode(() => bank.signOff(books(controller), statement.id, { hash: paper.hash, note: 'Agreed to the bank' }), 'SEGREGATION_OF_DUTIES');
    bank.signOff(books(accountant), statement.id, { hash: paper.hash, note: 'Agreed to the bank' });
    assert.deepEqual(blockedIds('FY202505-P01'), ['C10']);
  });

  it('C10 passes on a review of the current figures and fails again when the figures move under it', () => {
    review('FY202505-P01');
    assert.deepEqual(blockedIds('FY202505-P01'), []);
    const stray = ledger.propose(books(controller), { kind: 'MANUAL', accountingDate: '2025-05-20', narrative: 'Stray accrual', evidenceNote: 'Draft', lines: [{ account: '6010', debitMinor: 100 }, { account: '2040', creditMinor: 100 }] }, 'close-stray');
    assert.deepEqual(blockedIds('FY202505-P01'), ['C08'], 'an unposted journal holds the close');
    ledger.returnJournal(books(accountant, ledger.journalOf(books(controller), stray.id)!.version), stray.id, { contentHash: stray.contentHash, reason: 'Not needed' });
    assert.deepEqual(blockedIds('FY202505-P01'), []);
  });

  it('C07 holds a tax registration recorded but not verified', () => {
    const registration = setup.recordRegistration(books(taxer), { scheme: 'PAYE', reference: '123/AB45678', effectiveFrom: FIRST, evidenceNote: 'HMRC employer registration letter' });
    assert.deepEqual(blockedIds('FY202505-P01'), ['C07']);
    assert.match(close.periodGates(books(director), 'FY202505-P01').gates.find((gate) => gate.id === 'C07')!.detail, /PAYE/);
    setup.verifyRegistration(books(controller), registration.id, { evidenceNote: 'Checked against the HMRC online account' });
    assert.deepEqual(blockedIds('FY202505-P01'), []);
  });

  it('closes the first eleven months, each reviewed', () => {
    for (let month = 1; month <= 11; month++) {
      const id = `FY202505-P${String(month).padStart(2, '0')}`;
      review(id);
      assert.equal(closePeriod(id).status, 'HARD_CLOSED', id);
    }
  });
});

describe('the year end (C11)', () => {
  const ctId = `CT-${YEAR_END}`;
  it('holds the last month until the tax computation is approved and the technical review is on the current figures', () => {
    review('FY202505-P12');
    assert.deepEqual(blockedIds('FY202505-P12'), ['C11']);
    const detail = close.periodGates(books(director), 'FY202505-P12').gates.find((gate) => gate.id === 'C11')!.detail;
    assert.match(detail, /No corporation tax computation/);
    assert.match(detail, /No year-end technical review/);
  });

  it('approves the computation, which posts the provision and so stales the management review', () => {
    const paper = corptax.ctWorkpaper(books(taxer), { periodStart: FIRST, periodEnd: YEAR_END });
    assert.equal(paper.profitBeforeTaxMinor, 22_000_00);
    const draft = corptax.prepareCt(books(taxer), { periodStart: FIRST, periodEnd: YEAR_END, basisHash: paper.basisHash, adjustments: [] });
    assert.equal(draft.id, ctId);
    const approved = corptax.approveCt(books(accountant, versionOf(corptax.CT_COMPUTATION, ctId)), ctId, { contentHash: draft.contentHash, note: 'Agreed to the accounts' });
    assert.equal(approved.status, 'APPROVED');
    assert.ok(approved.providedMinor > 0);
    assert.deepEqual(blockedIds('FY202505-P12'), ['C10', 'C11']);
  });

  it('refuses a year-end review without its audit basis, and from a function that does not own it', () => {
    const figures = closeReview.reviewFigures(books(accountant), 'FY202505-P12');
    const notes = { subsequentEvents: 'None to the date of review', contingencies: 'None known', relatedParties: 'Directors’ loan nil', goingConcern: 'Cash covers twelve months' };
    throwsCode(() => closeReview.recordCloseReview(books(accountant), 'FY202505-P12', { kind: 'YEAR_END', trialBalanceHash: figures.trialBalanceHash, notes, auditStatus: 'EXEMPTION_REVIEWED', auditBasis: 'short' }), 'FIELD_INVALID');
    throwsCode(() => closeReview.recordCloseReview(books(controller), 'FY202505-P12', { kind: 'YEAR_END', trialBalanceHash: figures.trialBalanceHash, notes, auditStatus: 'EXEMPTION_REVIEWED', auditBasis: 'Small company exemption, s477, no member notice' }), 'FINANCE_FUNCTION_REQUIRED');
    throwsCode(() => closeReview.recordCloseReview(books(accountant), 'FY202505-P11', { kind: 'YEAR_END', trialBalanceHash: figures.trialBalanceHash, notes, auditStatus: 'EXEMPTION_REVIEWED', auditBasis: 'Small company exemption, s477, no member notice' }), 'FINANCE_PERIOD_STATE');
    closeReview.recordCloseReview(books(accountant), 'FY202505-P12', { kind: 'YEAR_END', trialBalanceHash: figures.trialBalanceHash, notes, auditStatus: 'EXEMPTION_REVIEWED', auditBasis: 'Small company exemption, s477, no member notice' });
    review('FY202505-P12');
    assert.deepEqual(blockedIds('FY202505-P12'), []);
  });

  it('refuses the pack before the year is closed, then closes the year', () => {
    throwsCode(() => pack.generatePack(books(controller), { yearEnd: YEAR_END }), 'FINANCE_PACK_NOT_CLOSED');
    assert.equal(closePeriod('FY202505-P12').status, 'HARD_CLOSED');
  });
});

describe('the statutory pack (§13.3, C12)', () => {
  let id: string;
  it('is generated from the closed year: size, audit status, ledger, close snapshots, statements and the tax position', () => {
    throwsCode(() => pack.generatePack(books(controller), { yearEnd: '2026-03-31' }), 'FIELD_INVALID');
    throwsCode(() => pack.generatePack(books(controller), { yearEnd: YEAR_END }), 'FIELD_INVALID', 'with no payroll, the average headcount is a person’s statement');
    throwsCode(() => pack.generatePack(books(taxer), { yearEnd: YEAR_END, averageEmployees: 2, employeesBasis: 'Two directors, no payroll' }), 'FINANCE_FUNCTION_REQUIRED');
    const generated = pack.generatePack(books(controller), { yearEnd: YEAR_END, averageEmployees: 2, employeesBasis: 'Two directors; no payroll is run through these books' });
    id = generated.id;
    assert.equal(id, `PACK-${YEAR_END}-e1`);
    assert.equal(generated.status, 'GENERATED');
    const manifest = generated.manifest as Record<string, any>;
    assert.equal(manifest.entity.framework, 'FRS102_1A');
    assert.equal(manifest.size.size, 'MICRO');
    assert.equal(manifest.size.auditExemptionDetermined, false);
    assert.equal(manifest.audit.status, 'EXEMPTION_REVIEWED');
    assert.equal(manifest.ledger.intact, true);
    assert.equal(manifest.close.length, 12);
    assert.ok(manifest.close.every((period: { trialBalanceHash: string | null }) => period.trialBalanceHash));
    assert.equal(manifest.statements.profitAndLoss.summary.profitBeforeTaxMinor, 22_000_00);
    assert.equal(manifest.trialBalance.balanced, true);
    assert.equal(manifest.comparatives, null);
    assert.match(manifest.comparativesNote, /No prior year/);
    assert.equal(manifest.tax.corporationTax[0].status, 'APPROVED');
    assert.deepEqual(generated.requiredArtifacts, ['FULL_ACCOUNTS', 'IXBRL_ACCOUNTS', 'IXBRL_COMPUTATION', 'CT600', 'PUBLIC_FILING_EXTRACT']);
  });

  it('is not ready to file without its documents, the accountant’s review and a director’s approval', () => {
    const { gates, blocked } = pack.packGates(books(director), id);
    assert.equal(blocked, true);
    assert.deepEqual(gates.filter((gate) => gate.status === 'BLOCKED').map((gate) => gate.id), ['C12-A', 'C12-B', 'C12-C', 'C12-E']);
    throwsCode(() => pack.markFilingReady(books(controller), id), 'FINANCE_PACK_STATE');
  });

  it('takes each document by its SHA-256, and a malformed hash is refused', () => {
    throwsCode(() => pack.attachArtifact(books(accountant), id, { kind: 'FULL_ACCOUNTS', sha256: 'not-a-hash', reference: 'Accounts v1' }), 'FIELD_INVALID');
    throwsCode(() => pack.attachArtifact(books(accountant), id, { kind: 'BALANCE_SHEET_PHOTO', sha256: sha('x'), reference: 'Accounts v1' }), 'FIELD_INVALID');
    for (const kind of ['FULL_ACCOUNTS', 'IXBRL_ACCOUNTS', 'IXBRL_COMPUTATION', 'CT600'] as const) {
      pack.attachArtifact(books(accountant), id, { kind, sha256: sha(`${kind} v1`), reference: `${kind} from the accounts production software` });
    }
    assert.deepEqual(pack.packGates(books(director), id).gates.find((gate) => gate.id === 'C12-A')!.detail, 'Missing: The version filed on the public register');
  });

  it('is reviewed by the accountant and approved by a director on the hash they read; an attachment withdraws both', () => {
    pack.attachArtifact(books(accountant), id, { kind: 'PUBLIC_FILING_EXTRACT', sha256: sha('filleted v1'), reference: 'Filleted accounts for the register' });
    let current = pack.packOverview(books(director)).packs.find((entry) => entry.id === id)!;
    throwsCode(() => pack.reviewPack(books(accountant), id, { hash: 'stale', note: 'Reviewed against the ledger' }), 'FINANCE_STALE_DECISION');
    throwsCode(() => pack.reviewPack(books(director), id, { hash: current.manifestHash, note: 'Reviewed against the ledger' }), 'FINANCE_FUNCTION_REQUIRED');
    throwsCode(() => pack.approvePack(books(director), id, { hash: current.manifestHash, note: 'Approved for filing' }), 'FINANCE_PACK_STATE');
    pack.reviewPack(books(accountant), id, { hash: current.manifestHash, note: 'Reviewed against the ledger and the workpapers' });
    pack.approvePack(books(director), id, { hash: current.manifestHash, note: 'Approved by the board on 12 June' });
    // A corrected document after approval: the approvals go, the hash moves.
    pack.attachArtifact(books(accountant), id, { kind: 'FULL_ACCOUNTS', sha256: sha('FULL_ACCOUNTS v2'), reference: 'Accounts v2, note 4 corrected' });
    current = pack.packOverview(books(director)).packs.find((entry) => entry.id === id)!;
    assert.equal(current.status, 'GENERATED');
    assert.equal(current.accountantReview, undefined);
    assert.equal(current.directorApproval, undefined);
    pack.reviewPack(books(accountant), id, { hash: current.manifestHash, note: 'Reviewed again with the corrected note' });
    throwsCode(() => pack.approvePack(books(director), id, { hash: 'the-old-hash', note: 'Approved' }), 'FINANCE_STALE_DECISION');
    pack.approvePack(books(director), id, { hash: current.manifestHash, note: 'Approved by the board on 19 June' });
    assert.equal(pack.packGates(books(director), id).blocked, false);
    assert.equal(pack.markFilingReady(books(controller), id).status, 'FILING_READY');
  });

  it('is recorded as filed at Companies House outside CONSTRUX; a rejection is corrected in a new edition', () => {
    const due = () => obligations.obligations(books(controller)).find((entry) => entry.key === `ACCOUNTS:${YEAR_END}`)!;
    assert.equal(due().dueDate, '2027-01-31');
    assert.notEqual(due().status, 'DONE');
    throwsCode(() => pack.recordPackSubmission(books(controller), id, { authority: 'HMRC_CT', channel: 'COMMERCIAL_SOFTWARE', submittedOn: '2026-06-20', reference: 'CH-1' }), 'FIELD_INVALID');
    const filed = pack.recordPackSubmission(books(controller), id, { authority: 'COMPANIES_HOUSE', channel: 'COMMERCIAL_SOFTWARE', submittedOn: '2026-06-20', reference: 'CH-SUB-0001' });
    assert.equal(filed.submissions[0]!.state, 'SUBMITTED_EXTERNALLY');
    assert.equal(filed.submissions[0]!.payloadHash, filed.manifestHash);
    throwsCode(() => pack.recordPackSubmission(books(controller), id, { authority: 'COMPANIES_HOUSE', channel: 'COMMERCIAL_SOFTWARE', submittedOn: '2026-06-20', reference: 'CH-SUB-0002' }), 'FINANCE_PACK_SUBMITTED');
    throwsCode(() => pack.generatePack(books(controller), { yearEnd: YEAR_END, averageEmployees: 2, employeesBasis: 'Two directors; no payroll is run through these books' }), 'FINANCE_PACK_AWAITING');
    throwsCode(() => pack.recordPackOutcome(books(controller), id, { authority: 'COMPANIES_HOUSE', outcome: 'REJECTED', on: '2026-06-22', receiptReference: 'CH-REJ-1' }), 'FIELD_INVALID', 'a rejection gives its reason');
    pack.recordPackOutcome(books(controller), id, { authority: 'COMPANIES_HOUSE', outcome: 'REJECTED', on: '2026-06-22', receiptReference: 'CH-REJ-1', reason: 'Director’s name on the balance sheet does not match the register' });
    assert.equal(pack.packFiling(books(controller), YEAR_END, 'COMPANIES_HOUSE'), 'REJECTED');
    const settings = platform.ledger.list(`${seed.tenantId}-governance`, 'FinanceSettings')[0]!.refId;
    const rejected = financeAgents.closeFindings(books(controller), '2026-06-22', settings).find((finding) => finding.key.startsWith(`finance:pack-rejected:${id}:`))!;
    assert.deepEqual([rejected.severity, rejected.rule!.id, rejected.rule!.blocking, rejected.rule!.ownerRole], ['URGENT', 'FIN-021', true, 'DIRECTOR']);
    throwsCode(() => pack.recordPackSubmission(books(controller), id, { authority: 'COMPANIES_HOUSE', channel: 'COMMERCIAL_SOFTWARE', submittedOn: '2026-06-23', reference: 'CH-SUB-0003' }), 'FINANCE_PACK_SUBMITTED');

    const second = pack.generatePack(books(controller), { yearEnd: YEAR_END, averageEmployees: 2, employeesBasis: 'Two directors; no payroll is run through these books' });
    assert.equal(second.id, `PACK-${YEAR_END}-e2`);
    assert.equal(pack.packOverview(books(director)).packs.find((entry) => entry.id === id)!.status, 'SUPERSEDED');
    assert.ok(!financeAgents.closeFindings(books(controller), '2026-06-23', settings).some((finding) => finding.key.startsWith('finance:pack-rejected:')), 'a corrected edition answers the rejection');
    for (const kind of second.requiredArtifacts) pack.attachArtifact(books(accountant), second.id, { kind, sha256: sha(`${kind} e2`), reference: `${kind}, second edition` });
    const hash = pack.packOverview(books(director)).packs.find((entry) => entry.id === second.id)!.manifestHash;
    // A qualified accountant on the board may review, but then may not also approve what they reviewed.
    const owner = platform.users(seed.tenantId).find((user) => user.id === seed.users.owner!.id)!;
    common.grantFunction(books(owner), { userId: director.id, function: 'ACCOUNTANT', reason: 'Qualified accountant on the board' }, platform.users(seed.tenantId).map((user) => ({ id: user.id, name: user.name, roles: user.roles, status: user.status })));
    pack.reviewPack(books(director), second.id, { hash, note: 'Reviewed the corrected edition' });
    throwsCode(() => pack.approvePack(books(director), second.id, { hash, note: 'Approved' }), 'SEGREGATION_OF_DUTIES');
    common.revokeFunction(books(owner), { userId: director.id, function: 'ACCOUNTANT', reason: 'Back to the board role only' });
  });
});

describe('obligations calendar', () => {
  it('computes the statutory dates for the year and records a date confirmed from the authority', () => {
    const list = obligations.obligations(books(controller), '2026-12-17');
    const ct = list.find((entry) => entry.key === `CT_PAYMENT:${YEAR_END}`)!;
    assert.equal(ct.calculatedDueDate, '2027-02-01');
    assert.equal(list.find((entry) => entry.key === `CT_RETURN:${YEAR_END}`)!.calculatedDueDate, '2027-04-30');
    throwsCode(() => obligations.confirmObligationDate(books(controller), { key: 'NOT_A_KEY:2026', dueDate: '2027-01-01', source: 'Letter' }), 'FIELD_INVALID');
    obligations.confirmObligationDate(books(taxer), { key: `CT_PAYMENT:${YEAR_END}`, dueDate: '2027-02-02', source: 'HMRC CT notice to deliver, reference 1234' });
    const confirmed = obligations.obligations(books(controller), '2026-12-17').find((entry) => entry.key === `CT_PAYMENT:${YEAR_END}`)!;
    assert.equal(confirmed.dueDate, '2027-02-02');
    assert.match(confirmed.dateBasis, /^Confirmed: HMRC CT notice/);
    assert.equal(confirmed.status, 'UPCOMING');
    // The amount is a figure of its own, never pence inside the sentence.
    assert.ok(Number.isSafeInteger(confirmed.amountMinor));
    assert.doesNotMatch(confirmed.detail, /\d{3,}/);
  });

  it('shows a year still in progress with its dates', () => {
    // Read part-way through the first year: its corporation tax and accounts dates are already known.
    const list = obligations.obligations(books(controller), '2025-09-30');
    const ct = list.find((entry) => entry.key === `CT_PAYMENT:${YEAR_END}`)!;
    assert.equal(ct.calculatedDueDate, '2027-02-01');
    assert.equal(ct.status, 'UPCOMING');
    assert.ok(list.some((entry) => entry.key === `ACCOUNTS:${YEAR_END}` && entry.calculatedDueDate === '2027-01-31'));
  });
});

describe('the books watch (§14.3)', () => {
  const settingsRef = () => platform.ledger.list(`${seed.tenantId}-governance`, 'FinanceSettings')[0]!.refId;
  const onProject = (user: PlatformUser) => platform.context(authOf(platform, user.id), seed.projectId, { source: 'WEB' });
  const watch = (ctx: EngineContext, on: string) => financeAgents.closeFindings(ctx, on, settingsRef());
  const stageOf = (on: string, key: string) => watch(books(controller), on).filter((finding) => finding.key.startsWith(`finance:obligation:${key}:`));

  it('raises a statutory deadline at 30, 14, 7 and 1 days and once it is late, from the calendar’s own date', () => {
    const due = obligations.obligations(books(controller), '2027-01-03').find((entry) => entry.key === `CT_PAYMENT:${YEAR_END}`)!;
    assert.equal(due.dueDate, '2027-02-02', 'the date confirmed from HMRC, not the calculation');
    assert.deepEqual(stageOf('2026-12-01', `CT_PAYMENT:${YEAR_END}`), [], 'nothing more than thirty days out');
    const expectations: Array<[string, string, string]> = [['2027-01-03', '30', 'INFO'], ['2027-01-20', '14', 'INFO'], ['2027-01-28', '7', 'ATTENTION'], ['2027-02-01', '1', 'URGENT'], ['2027-02-05', 'overdue', 'URGENT']];
    for (const [on, stage, severity] of expectations) {
      const [finding, ...rest] = stageOf(on, `CT_PAYMENT:${YEAR_END}`);
      assert.equal(rest.length, 0, on);
      assert.equal(finding!.key, `finance:obligation:CT_PAYMENT:${YEAR_END}:2027-02-02:${stage}`, on);
      assert.equal(finding!.severity, severity, on);
      assert.deepEqual([finding!.rule!.id, finding!.rule!.ownerRole, finding!.rule!.dueOn, finding!.rule!.blocking, finding!.rule!.version], ['FIN-015', 'TAX', '2027-02-02', false, financeAgents.FINANCE_RULE_VERSION], on);
      assert.equal(finding!.rule!.fact!.amountMinor, due.amountMinor, 'the fact is the calendar’s figure');
      assert.doesNotMatch(finding!.summary, /\d{5,}/, 'money is written as money');
    }
    assert.match(stageOf('2027-02-05', `CT_PAYMENT:${YEAR_END}`)[0]!.summary, /is 3 days late/);
    assert.match(stageOf('2027-02-01', `CT_PAYMENT:${YEAR_END}`)[0]!.summary, /due in 1 day, on 2027-02-02: £/);
    const accounts = stageOf('2027-01-25', `ACCOUNTS:${YEAR_END}`)[0]!;
    assert.deepEqual([accounts.rule!.ownerRole, accounts.severity], ['DIRECTOR', 'ATTENTION']);
    assert.match(accounts.consequence, /Companies House penalty/);
  });

  it('says when the bank position is out of date (FIN-027)', () => {
    const stale = watch(books(controller), '2026-12-17').find((finding) => finding.key.startsWith('finance:bank-stale:1000:'))!;
    assert.match(stale.summary, /runs to 2026-04-30.*231 days old/);
    assert.deepEqual([stale.rule!.id, stale.rule!.ownerRole, stale.rule!.fact!.days], ['FIN-027', 'TREASURY', 231]);
    assert.ok(!watch(books(controller), '2026-05-20').some((finding) => finding.key.startsWith('finance:bank-stale:')), 'a statement three weeks old is current');
  });

  it('reads the books on the company record whichever project it wakes on, and says nothing to somebody who may not read them', () => {
    const fromProject = watch(onProject(controller), '2027-01-28').map((finding) => finding.key);
    assert.ok(fromProject.includes(`finance:obligation:CT_PAYMENT:${YEAR_END}:2027-02-02:7`));
    const supervisor = platform.users(seed.tenantId).find((user) => user.roles.includes('SUPERVISOR'))!;
    assert.deepEqual(watch(onProject(supervisor), '2027-01-28'), []);
  });

  it('keeps its findings off the project queue of somebody who may not read the books', async () => {
    const report = await agentRuntime.runAgents(onProject(controller), { only: ['books watch'] });
    assert.ok(report.proposals.length > 0, 'the watch raised what it found');
    const supervisor = platform.users(seed.tenantId).find((user) => user.roles.includes('SUPERVISOR'))!;
    const fromBooks = (user: PlatformUser) => agentRuntime.pendingProposals(onProject(user)).filter((proposal) => proposal.agent === 'books watch');
    assert.ok(fromBooks(controller).length > 0);
    assert.ok(fromBooks(controller).every((proposal) => proposal.finding.key.startsWith('finance:')));
    assert.deepEqual(fromBooks(supervisor), []);
  });
});

describe('over the API', () => {
  let server: Server;
  let base = '';
  const token = (user: PlatformUser) => issueTokens({ actorId: user.id, tenantId: user.tenantId, partyId: user.partyId, roles: user.roles, mfaSatisfied: true }).accessToken;
  const call = async (user: PlatformUser, method: 'GET' | 'POST', path: string, payload?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${token(user)}`, 'content-type': 'application/json', ...headers }, ...(payload === undefined ? {} : { body: JSON.stringify(payload) }) });
    return { status: response.status, body: (await response.json().catch(() => undefined)) as any };
  };
  before(async () => {
    server = createGateway(platform);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  });
  after(() => server.close());

  it('reads the close, the pack, the obligations, the bank, VAT, CIS, payroll, stock and corporation tax', async () => {
    for (const path of ['/v1/finance/periods/FY202505-P12/gates', '/v1/finance/periods/FY202505-P12/review', '/v1/finance/statutory-packs', `/v1/finance/statutory-packs/PACK-${YEAR_END}-e2/gates`, '/v1/finance/obligations?asOf=2026-12-17', '/v1/finance/bank', '/v1/finance/vat', '/v1/finance/cis', '/v1/finance/corporation-tax', '/v1/finance/stock', '/v1/finance/intercompany']) {
      const response = await call(controller, 'GET', path);
      assert.equal(response.status, 200, `${path}: ${JSON.stringify(response.body)}`);
    }
    const packs = await call(controller, 'GET', '/v1/finance/statutory-packs');
    assert.equal(packs.body.years.find((year: { end: string }) => year.end === YEAR_END).closed, true);
    assert.match(packs.body.label, /not recognised by HMRC or Companies House/);
    const intercompany = await call(controller, 'GET', '/v1/finance/intercompany');
    assert.equal(intercompany.body.group, null, 'not in a group: nothing to raise to');
  });

  it('refuses a site supervisor every finance read, and refuses an unknown field', async () => {
    const supervisor = platform.users(seed.tenantId).find((user) => user.roles.includes('SUPERVISOR'))!;
    for (const path of ['/v1/finance/statutory-packs', '/v1/finance/obligations', '/v1/finance/bank', '/v1/finance/corporation-tax', '/v1/finance/payroll']) {
      assert.equal((await call(supervisor, 'GET', path)).status, 403, path);
    }
    const bad = await call(controller, 'POST', '/v1/finance/obligations/confirm', { key: `CT_PAYMENT:${YEAR_END}`, dueDate: '2027-02-02', source: 'HMRC notice', extra: true });
    assert.equal(bad.status, 400);
  });

  it('never shows the books to somebody invited in from another company, whatever their project role', async () => {
    // A commercial role reaches FINANCE on the matrix; a guest invited as one holds it.
    const pmCtx = platform.context(seed.users.pm!.auth, seed.projectId, { source: 'WEB' });
    const sent = invitation.inviteToProject(platform, pmCtx, { name: 'Sub QS', email: 'qs@subcontractor.example', roles: ['COMMERCIAL_MANAGER'], external: true, organisation: 'Subcontractor Ltd', because: 'Quantity surveyor for the groundworks package on this project.' });
    const guest = platform.user(invitation.acceptInvitation(platform, pmCtx, { invitationId: sent.invitationId }).userId);
    assert.equal(guest.external, true, 'the fixture must actually be a guest');
    for (const path of ['/v1/finance/overview', '/v1/finance/journals', '/v1/finance/bank', '/v1/finance/statutory-packs', '/v1/finance/cvr', `/v1/finance/cvr/${seed.projectId}`]) {
      const response = await call(guest, 'GET', path);
      assert.equal(response.status, 403, `${path}: ${JSON.stringify(response.body)}`);
    }
    // Another project of the host: the project gate refuses it before the books are asked.
    const other = seed.workingProjects[0]!.projectId;
    assert.ok([403, 404].includes((await call(guest, 'GET', `/v1/finance/cvr/${other}`)).status));
  });

  it('keeps payroll to those who run it: the controller may read it, a tax manager may not', async () => {
    assert.equal((await call(controller, 'GET', '/v1/finance/payroll')).status, 200);
    assert.equal((await call(taxer, 'GET', '/v1/finance/payroll')).status, 403);
  });

  it('refuses a group consolidation to somebody with no role in that group', async () => {
    const response = await call(controller, 'GET', '/v1/groups/no-such-group/finance/consolidations');
    assert.ok([403, 404].includes(response.status), `got ${response.status}`);
  });

  it('records the CT600 over the API, then the calendar shows the return done', async () => {
    const id = `CT-${YEAR_END}`;
    const filed = await call(taxer, 'POST', `/v1/finance/corporation-tax/computations/${id}/submission`, { submittedOn: '2026-06-25', receiptReference: 'HMRC-CT600-RECEIPT-77', channel: 'COMMERCIAL_SOFTWARE' }, { 'If-Match': String(versionOf(corptax.CT_COMPUTATION, id)) });
    assert.equal(filed.status, 201, JSON.stringify(filed.body));
    const list = await call(controller, 'GET', '/v1/finance/obligations?asOf=2026-12-17');
    assert.equal(list.body.find((entry: { key: string }) => entry.key === `CT_RETURN:${YEAR_END}`).status, 'DONE');
  });
});
