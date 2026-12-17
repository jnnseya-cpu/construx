import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { financeAddDays, financeAddMonths } from '../src/domain/finance/calc.ts';
import * as common from '../src/domain/finance/common.ts';
import * as corporate from '../src/domain/finance/corporate.ts';
import * as ledger from '../src/domain/finance/ledger.ts';
import * as reports from '../src/domain/finance/reports.ts';
import * as setup from '../src/domain/finance/setup.ts';
import type { EngineContext } from '../src/engines/context.ts';
import { Platform, type PlatformUser } from '../src/platform.ts';
import { authOf, seedDemoProject, type SeedResult } from '../src/seed.ts';
import { throwsCode } from './helpers.ts';

/**
 * Corporate transactions (specification §10.3): dividends only out of
 * distributable profits and never an expense, directors' loans with the
 * members' approval above £10,000 and never authorised by the director
 * concerned, the related-party review before authorisation, and each type
 * posting what it is when treasury records the money moving.
 */

let platform: Platform;
let seed: SeedResult;
let controller: PlatformUser;
let treasurer: PlatformUser;
let accountant: PlatformUser;
let arClerk: PlatformUser;
let director: PlatformUser;
let secondDirector: PlatformUser;
let people: Array<{ id: string; name: string }>;
let sequence = 0;
const key = () => `corporate-key-${++sequence}`;
const today = new Date().toISOString().slice(0, 10);
const yearStart = financeAddMonths(`${today.slice(0, 7)}-01`, -6);
const day = (offset: number) => financeAddDays(today, offset);
const books = (user: PlatformUser, version?: number): EngineContext =>
  platform.context(authOf(platform, user.id), `${seed.tenantId}-governance`, { source: 'WEB', ...(version === undefined ? {} : { expectedVersion: version }) });
const fv = (type: string, id: string) => platform.ledger.get({ refType: type, refId: `${seed.tenantId}/${id}` })!.version;
const linesOf = (journalId: string) => ledger.journalOf(books(controller), journalId)!.lines.map((line) => [line.account, line.debitMinor - line.creditMinor]);

function journal(lines: ledger.LineInput[], accountingDate: string, narrative: string) {
  const proposed = ledger.propose(books(controller), { kind: 'MANUAL', accountingDate, narrative, evidenceNote: 'Invoice and bank statement on file', lines }, key());
  ledger.approve(books(accountant, fv(ledger.JOURNAL, proposed.id)), proposed.id, { contentHash: proposed.contentHash });
  return ledger.post(books(controller, fv(ledger.JOURNAL, proposed.id)), proposed.id, { contentHash: proposed.contentHash });
}

type Proposal = Parameters<typeof corporate.proposeCorporate>[1];
const propose = (input: Partial<Proposal> & Pick<Proposal, 'type' | 'amountMinor'>, by: PlatformUser = controller) =>
  corporate.proposeCorporate(books(by), { plannedOn: day(-20), bankAccount: '1000', evidenceReference: 'Board minutes of the meeting', purpose: 'As the board resolved', ...input }, people);
const authorise = (record: corporate.CorporateTransaction, by: PlatformUser = director) => corporate.authoriseCorporate(books(by), record.id, { contentHash: record.contentHash });
const settle = (record: corporate.CorporateTransaction, settledOn = day(-15)) => corporate.settleCorporate(books(treasurer), record.id, { settledOn, bankReference: `BACS-${record.id}` });

before(async () => {
  platform = new Platform();
  seed = await seedDemoProject(platform);
  const operator = platform.createOperator({ name: 'Ops', email: 'ops-corporate@construx.example' });
  platform.setModuleGrant({ moduleId: 'FINANCE', tenantId: seed.tenantId, status: 'ACTIVE', reason: 'Corporate transaction tests', decidedBy: operator.id });
  const make = (name: string, email: string, roles: PlatformUser['roles']) => platform.createUser({ tenantId: seed.tenantId, name, email, roles });
  controller = make('Financial Controller', 'fc@corporate.example', ['COMMERCIAL_MANAGER']);
  treasurer = make('Treasurer', 'treasury@corporate.example', ['COMMERCIAL_MANAGER']);
  accountant = make('Independent Accountant', 'acc@corporate.example', ['COMMERCIAL_MANAGER']);
  arClerk = make('Sales Ledger Clerk', 'sl@corporate.example', ['COMMERCIAL_MANAGER']);
  director = make('Finance Director', 'fd@corporate.example', ['OWNER']);
  secondDirector = make('Managing Director', 'md@corporate.example', ['OWNER']);
  const named = platform.users(seed.tenantId).map((user) => ({ id: user.id, name: user.name, roles: user.roles, status: user.status }));
  people = named.map(({ id, name }) => ({ id, name }));
  const owner = platform.users(seed.tenantId).find((user) => user.id === seed.users.owner!.id)!;
  for (const [who, fn] of [
    [controller, 'CONTROLLER'],
    [treasurer, 'TREASURY'],
    [accountant, 'ACCOUNTANT'],
    [arClerk, 'AR_CLERK'],
    [director, 'DIRECTOR'],
    [secondDirector, 'DIRECTOR'],
  ] as const) {
    common.grantFunction(books(owner), { userId: who.id, function: fn, reason: 'Corporate transaction tests' }, named);
  }
  setup.setUp(books(controller), { legalName: 'Meridian Infrastructure Group Ltd', companyNumber: '01234567', firstYearStart: yearStart });
  setup.activate(books(director), { note: 'New books for the corporate transaction tests', newCompanyNoOpeningBalances: true }, false);
});

describe('share capital, and who may do what', () => {
  it('£50,000 paid in for shares posts to share capital when treasury records it, not before', () => {
    const shares = propose({ type: 'SHARE_CAPITAL', amountMinor: 50_000_00, counterparty: 'The founding shareholders', evidenceReference: 'SH01 return of allotment, 10 shares of £5,000' });
    assert.equal(shares.status, 'PROPOSED');
    assert.equal(shares.relatedParty.is, false);
    const authorised = authorise(shares);
    assert.equal(authorised.status, 'AUTHORISED');
    assert.equal(ledger.accountBalance(books(controller), '3000'), 0, 'authorising moves no money and posts nothing');
    const settled = settle(shares, day(-150));
    assert.equal(settled.status, 'SETTLED');
    assert.deepEqual(linesOf(settled.settlement!.journalId), [['1000', 50_000_00], ['3000', -50_000_00]]);
    throwsCode(() => settle(shares), 'FINANCE_CORPORATE_STATE');
  });

  it('a sales ledger clerk cannot propose one, treasury cannot authorise one, the proposer cannot authorise their own', () => {
    throwsCode(() => propose({ type: 'SHARE_CAPITAL', amountMinor: 1_00, counterparty: 'A shareholder' }, arClerk), 'FINANCE_FUNCTION_REQUIRED');
    const record = propose({ type: 'LOAN_DRAWDOWN', amountMinor: 20_000_00, counterparty: 'Northern Bank plc', evidenceReference: 'Facility letter dated 3 March' }, director);
    throwsCode(() => authorise(record, treasurer), 'FINANCE_FUNCTION_REQUIRED');
    throwsCode(() => authorise(record, director), 'SEGREGATION_OF_DUTIES');
    throwsCode(() => corporate.authoriseCorporate(books(secondDirector), record.id, { contentHash: 'sha256:not-what-was-read' }), 'FINANCE_STALE_DECISION');
    settle(authorise(record, secondDirector), day(-140));
  });

  it('a company has no drawings, and a contribution without shares goes to a reserve kept for it', () => {
    throwsCode(() => propose({ type: 'DRAWINGS', amountMinor: 1_000_00, counterparty: 'The owner' }), 'FIELD_INVALID');
    throwsCode(() => propose({ type: 'CAPITAL_CONTRIBUTION', amountMinor: 5_000_00, counterparty: 'The parent', reserveAccount: '3000' }), 'FIELD_INVALID');
    setup.addAccount(books(controller), { code: '3500', name: 'Capital contribution reserve', type: 'EQUITY', reportGroup: 'Capital and reserves', reason: 'Contributions from the shareholders without shares' });
    const record = propose({ type: 'CAPITAL_CONTRIBUTION', amountMinor: 5_000_00, counterparty: 'The parent', reserveAccount: '3500', evidenceReference: 'Shareholder letter of contribution' });
    const settled = settle(authorise(record), day(-130));
    assert.deepEqual(linesOf(settled.settlement!.journalId), [['1000', 5_000_00], ['3500', -5_000_00]]);
  });

  it('a grant is income only when its conditions are met, and a loan repayment splits principal from interest', () => {
    throwsCode(() => propose({ type: 'GRANT_RECEIVED', amountMinor: 2_000_00, counterparty: 'Innovate UK' }), 'FIELD_INVALID');
    const grant = propose({ type: 'GRANT_RECEIVED', amountMinor: 2_000_00, counterparty: 'Innovate UK', evidenceReference: 'Grant offer letter IUK-2207', conditionsMet: 'Final project report accepted by the funder on 2 March' });
    assert.deepEqual(linesOf(settle(authorise(grant), day(-120)).settlement!.journalId), [['1000', 2_000_00], ['4900', -2_000_00]]);
    throwsCode(() => propose({ type: 'LOAN_REPAYMENT', amountMinor: 5_500_00, interestMinor: 6_000_00, counterparty: 'Northern Bank plc' }), 'FIELD_INVALID');
    const repayment = propose({ type: 'LOAN_REPAYMENT', amountMinor: 5_500_00, interestMinor: 500_00, counterparty: 'Northern Bank plc', evidenceReference: 'Facility letter dated 3 March, schedule 2' });
    assert.deepEqual(linesOf(settle(authorise(repayment), day(-110)).settlement!.journalId), [['2300', 5_000_00], ['7000', 500_00], ['1000', -5_500_00]]);
  });
});

describe('dividends (§10.3)', () => {
  before(() => {
    // Trading this year: £30,000 earned, £10,000 rent. With the grant, the loan interest and nothing else, profit is £21,500.
    journal([{ account: '1000', debitMinor: 30_000_00 }, { account: '4020', creditMinor: 30_000_00 }], day(-100), 'Consultancy fees received');
    journal([{ account: '6010', debitMinor: 10_000_00 }, { account: '1000', creditMinor: 10_000_00 }], day(-95), 'Office rent');
  });

  it('the books show what is distributable: retained earnings and the year’s profit, less what is paid and authorised', () => {
    const reserves = corporate.distributableReserves(books(controller), today);
    assert.equal(reserves.yearProfitMinor, 21_500_00);
    assert.equal(reserves.availableMinor, 21_500_00);
  });

  let first: corporate.CorporateTransaction;
  it('a dividend to the shareholder directors is reviewed for disclosure before it is authorised, and not beyond distributable profits', () => {
    const tooMuch = propose({ type: 'DIVIDEND', amountMinor: 25_000_00, counterparty: 'The shareholders on the register', relatedParty: true, relationship: 'Shareholders who are directors', relevantAccounts: 'Management accounts to the end of last month', evidenceReference: 'Board minutes resolving an interim dividend' });
    throwsCode(() => authorise(tooMuch), 'FINANCE_RELATED_PARTY_REVIEW');
    throwsCode(() => corporate.reviewRelatedParty(books(controller), tooMuch.id, { disclosure: 'The proposer cannot review their own' }), 'FINANCE_FUNCTION_REQUIRED');
    corporate.reviewRelatedParty(books(accountant), tooMuch.id, { disclosure: 'Disclosed as a related-party transaction with the directors in the notes' });
    const refusal = throwsCode(() => authorise(tooMuch), 'FINANCE_DIVIDEND_EXCEEDS_RESERVES');
    assert.match(refusal.message!, /£25,000\.00 is more than the £21,500\.00/);
    assert.equal(corporate.rejectCorporate(books(director), tooMuch.id, { reason: 'More than the company can lawfully pay' }).status, 'REJECTED');

    first = propose({ type: 'DIVIDEND', amountMinor: 15_000_00, counterparty: 'The shareholders on the register', relatedParty: true, relationship: 'Shareholders who are directors', relevantAccounts: 'Management accounts to the end of last month', evidenceReference: 'Board minutes resolving an interim dividend' });
    corporate.reviewRelatedParty(books(accountant), first.id, { disclosure: 'Disclosed as a related-party transaction with the directors in the notes' });
    const authorised = authorise(first);
    assert.equal(authorised.authorisation!.distributableMinor, 21_500_00);
  });

  it('a second dividend counts the first as already spoken for', () => {
    const second = propose({ type: 'DIVIDEND', amountMinor: 8_000_00, counterparty: 'The shareholders on the register', relevantAccounts: 'Management accounts to the end of last month', evidenceReference: 'Board minutes resolving a second interim' });
    throwsCode(() => authorise(second), 'FINANCE_DIVIDEND_EXCEEDS_RESERVES');
    corporate.rejectCorporate(books(accountant), second.id, { reason: 'Only £6,500 remains distributable' });
  });

  it('paid, it is a distribution in equity, never an expense: profit is unchanged and the reserves fall', () => {
    const before = reports.profitAndLoss(books(controller), { from: yearStart, to: today }).summary.profitAfterTaxMinor;
    const settled = settle(first, day(-10));
    assert.deepEqual(linesOf(settled.settlement!.journalId), [['3200', 15_000_00], ['1000', -15_000_00]]);
    assert.equal(reports.profitAndLoss(books(controller), { from: yearStart, to: today }).summary.profitAfterTaxMinor, before);
    assert.equal(corporate.distributableReserves(books(controller), today).availableMinor, 6_500_00);
    const flow = reports.cashFlow(books(controller), { from: day(-10), to: day(-10) });
    assert.deepEqual(flow.sections.map((section) => [section.category, section.totalMinor]), [['Financing: loans, leases, interest, directors and shareholders', -15_000_00]]);
  });

  it('a dividend whose profits have gone by the day it is paid is not paid', () => {
    const late = propose({ type: 'DIVIDEND', amountMinor: 5_000_00, counterparty: 'The shareholders on the register', relevantAccounts: 'Management accounts to the end of last month', evidenceReference: 'Board minutes resolving a third interim' });
    authorise(late);
    journal([{ account: '7030', debitMinor: 4_000_00 }, { account: '1000', creditMinor: 4_000_00 }], day(-5), 'A debt written off');
    const refusal = throwsCode(() => settle(late, day(-4)), 'FINANCE_DIVIDEND_EXCEEDS_RESERVES');
    assert.match(refusal.message!, /take it back to the board/);
  });
});

describe('directors’ loans (§10.3, Companies Act 2006 ss.197, 207)', () => {
  it('a loan to a director is always a related party, never authorised by that director, and above £10,000 needs the members’ approval', () => {
    const big = propose({ type: 'DIRECTOR_LOAN_OUT', amountMinor: 12_000_00, directorId: secondDirector.id, evidenceReference: 'Board minutes approving a loan to the managing director' });
    assert.deepEqual(big.relatedParty, { is: true, relationship: 'Director' });
    assert.equal(big.counterparty, 'Managing Director');
    corporate.reviewRelatedParty(books(accountant), big.id, { disclosure: 'Disclosed as an advance to a director under s.413' });
    throwsCode(() => authorise(big, secondDirector), 'SEGREGATION_OF_DUTIES');
    throwsCode(() => authorise(big, director), 'FINANCE_DIRECTOR_LOAN_APPROVAL');
    corporate.rejectCorporate(books(director), big.id, { reason: 'Needs the members’ approval first' });
  });

  it('£8,000 is authorised and posts to the loan account; another £3,000 would take it past £10,000 and needs the approval referenced', () => {
    const small = propose({ type: 'DIRECTOR_LOAN_OUT', amountMinor: 8_000_00, directorId: secondDirector.id, evidenceReference: 'Board minutes approving a loan to the managing director' });
    corporate.reviewRelatedParty(books(accountant), small.id, { disclosure: 'Disclosed as an advance to a director under s.413' });
    assert.equal(authorise(small, director).authorisation!.directorOwesAfterMinor, 8_000_00);
    assert.deepEqual(linesOf(settle(small, day(-3)).settlement!.journalId), [['2320', 8_000_00], ['1000', -8_000_00]]);
    const more = propose({ type: 'DIRECTOR_LOAN_OUT', amountMinor: 3_000_00, directorId: secondDirector.id, evidenceReference: 'Board minutes approving a further loan' });
    corporate.reviewRelatedParty(books(accountant), more.id, { disclosure: 'Disclosed as an advance to a director under s.413' });
    throwsCode(() => authorise(more, director), 'FINANCE_DIRECTOR_LOAN_APPROVAL');
    corporate.rejectCorporate(books(director), more.id, { reason: 'Proposed again with the members’ approval' });
    const approved = propose({ type: 'DIRECTOR_LOAN_OUT', amountMinor: 3_000_00, directorId: secondDirector.id, evidenceReference: 'Board minutes approving a further loan', membersApproval: 'Ordinary resolution of the members passed in writing' });
    corporate.reviewRelatedParty(books(accountant), approved.id, { disclosure: 'Disclosed as an advance to a director under s.413' });
    assert.equal(authorise(approved, director).authorisation!.directorOwesAfterMinor, 11_000_00);
  });

  it('a director paying in credits the loan account; a director’s loan names a person in the company', () => {
    throwsCode(() => propose({ type: 'DIRECTOR_LOAN_IN', amountMinor: 1_000_00, directorId: 'nobody' }), 'FIELD_INVALID');
    const repaid = propose({ type: 'DIRECTOR_LOAN_IN', amountMinor: 2_000_00, directorId: secondDirector.id, evidenceReference: 'Bank transfer from the director' });
    corporate.reviewRelatedParty(books(accountant), repaid.id, { disclosure: 'Disclosed as a repayment by a director under s.413' });
    assert.deepEqual(linesOf(settle(authorise(repaid, director), day(-2)).settlement!.journalId), [['1000', 2_000_00], ['2320', -2_000_00]]);
  });

  it('a rejected or settled transaction is beyond stopping', () => {
    const settled = corporate.corporateTransactions(books(controller)).find((entry) => entry.status === 'SETTLED')!;
    throwsCode(() => corporate.rejectCorporate(books(director), settled.id, { reason: 'Too late to stop' }), 'FINANCE_CORPORATE_STATE');
  });
});
