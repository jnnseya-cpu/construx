import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { before, describe, it } from 'node:test';
import * as structure from '../src/domain/structure.ts';
import * as authority from '../src/domain/purchasing/authority.ts';
import { normaliseIban, parseCamt053 } from '../src/domain/purchasing/bankfiles.ts';
import * as orders from '../src/domain/purchasing/orders.ts';
import * as payables from '../src/domain/purchasing/payables.ts';
import * as payments from '../src/domain/purchasing/payments.ts';
import * as receipts from '../src/domain/purchasing/receipts.ts';
import * as requisitions from '../src/domain/purchasing/requisitions.ts';
import * as treasury from '../src/domain/purchasing/treasury.ts';
import * as cost from '../src/engines/cost.ts';
import type { EngineContext } from '../src/engines/context.ts';
import type { AuthContext } from '../src/identity/auth.ts';
import { findByHash, findByHashInProject } from '../src/evidence/registry.ts';
import { Platform } from '../src/platform.ts';
import { authOf, seedDemoProject, type SeedResult } from '../src/seed.ts';

/**
 * Purchasing, stage 4: payables cleared by finance, and the Treasury & Earned
 * Value module — bank details verified by a second person, batches locked
 * against open balances and authorised by somebody else, ISO 20022 files,
 * statements reconciled line by line, returns that reopen what came back.
 */

let platform: Platform;
let seed: SeedResult;
let project: string;
let commercial: AuthContext;
let finance: AuthContext;
let authoriser: AuthContext;
let sequence = 0;
const key = () => `treasury-key-${++sequence}-${Date.now()}`;
const today = () => new Date().toISOString().slice(0, 10);
const evidence = (label: string) => createHash('sha256').update(label).digest('hex');
const ctxOf = (auth: AuthContext, version?: number, projectId = project): EngineContext => platform.context(auth, projectId, { source: 'WEB', ...(version === undefined ? {} : { expectedVersion: version }) });
const as = (who: string, version?: number) => ctxOf(seed.users[who]!.auth, version);
const company = (auth: AuthContext, version?: number) => ctxOf(auth, version, `${seed.tenantId}-governance`);
const v = (refType: string, id: string) => platform.ledger.get({ refType, refId: id })!.version;
const refused = (fn: () => unknown, code: string) => assert.throws(fn, (error: { code?: string }) => error.code === code, `expected ${code}`);
const withoutMfa = (auth: AuthContext): AuthContext => ({ ...auth, mfaSatisfied: false });

let quote = 0;
/** An order for `quantity` tonnes at £100, all of it received, invoiced, assessed and approved: a payable of quantity × £100. */
function payableFor(partyId: string, quantity: string): string {
  const requisition = requisitions.createRequisition(as('qs'), {
    currency: 'GBP', scope: 'Type 1 sub-base', need: 'Sub-base for the yard in week 3', deliveryLocation: 'Gate 1', deliveryDate: '2027-02-01', supplierPartyId: partyId, quoteReference: `Q-T-${++quote}`,
    lines: [{ description: 'Type 1 sub-base', quantity, unit: 't', rate: '100', allocations: [{ costCode: '2.1', percent: '100' }] }],
  }, key());
  requisitions.submitRequisition(as('qs', v('Requisition', requisition.id)), requisition.id, key());
  requisitions.decideRequisition(ctxOf(commercial, v('Requisition', requisition.id)), requisition.id, { decision: 'APPROVE', note: 'Within budget' }, key());
  let order = orders.createOrder(as('qs'), {
    orderType: 'GOODS', supplierPartyId: partyId, terms: { paymentTermsDays: 30, deliveryTerms: 'Delivered to gate 1' }, tax: { treatment: 'STANDARD', ratePercent: '20' },
    lines: [{ requisitionId: requisition.id, requisitionLineId: 'L1', quantity, rate: '100', deliveryDate: '2027-02-01' }],
  }, key());
  orders.submitOrder(as('qs', v('PurchaseOrder', order.id)), order.id, key());
  orders.decideOrder(ctxOf(commercial, v('PurchaseOrder', order.id)), order.id, { decision: 'APPROVE', note: 'Fine', hash: orders.approvalHash(orders.orderOf(as('qs'), order.id))! }, key());
  order = orders.issueOrder(as('qs', v('PurchaseOrder', order.id)), order.id, { recipient: 'Orders desk', channel: 'EMAIL' }, key());
  const line = order.revisions[0]!.lines[0]!.lineId;
  receipts.recordReceipt(as('constructionManager'), { orderId: order.id, deliveryReference: `DN-T-${quote}`, receivedOn: today(), lines: [{ lineId: line, acceptedQuantity: quantity, inspection: 'PASSED' }], evidence: [{ hash: evidence(`ticket ${quote}`), description: 'Delivery ticket' }] }, key());
  const invoice = payments.intakeRequest(as('qs'), {
    documentType: 'INVOICE', documentReference: `INV-T-${quote}`, documentDate: today(), supplierPartyId: partyId, currency: 'GBP', taxMinor: Number(quantity) * 20_00,
    document: { hash: evidence(`invoice ${quote}`), filename: `INV-T-${quote}.pdf` }, lines: [{ orderId: order.id, orderLineId: line, quantity, rate: '100' }],
  }, 'MANUAL', key());
  const assessed = payments.assessRequest(as('qs', v('PaymentRequest', invoice.id)), invoice.id, {}, key());
  const approved = payments.decideRequest(ctxOf(commercial, v('PaymentRequest', invoice.id)), invoice.id, { decision: 'APPROVE', note: 'Checked', hash: assessed.assessment!.hash }, key());
  return approved.obligations[0]!.id;
}

function clear(payableId: string, route: 'CONSTRUX' | 'ERP' = 'CONSTRUX', erpLiabilityId = `AP-${payableId.slice(-8)}`) {
  const payable = payables.payableOf(ctxOf(finance), payableId);
  return payables.reviewPayable(ctxOf(finance, payable.reviewVersion), payableId, { decision: 'ACCEPT', note: 'Bill on the ERP, coding and supplier checked', approvalHash: payable.approval.hash, erpLiabilityId, vatMinor: 0, route }, key());
}

function open(payableId: string) {
  return payables.payableOf(ctxOf(finance), payableId);
}

let account: string;
function batch(allocations: Array<{ payableId: string; amountMinor: number }>) {
  return treasury.prepareBatch(as('qs'), { payingAccountId: account, executionDate: today(), allocations }, key());
}
function authorised(batchId: string, who = authoriser) {
  const prepared = treasury.batches(as('qs')).find((entry) => entry.id === batchId)!;
  return treasury.authoriseBatch(ctxOf(who, v('PaymentBatch', batchId)), batchId, { snapshotHash: prepared.snapshotHash, fundsConfirmed: true, fundsNote: 'Balance checked on the portal this morning', note: 'Payees and amounts checked' }, key());
}
function released(batchId: string, outcome: 'SUBMITTED' | 'UNKNOWN' = 'SUBMITTED') {
  return treasury.releaseBatch(as('qs', v('PaymentBatch', batchId)), batchId, { outcome, evidenceHash: evidence(`portal ${batchId} ${outcome} ${sequence}`), note: outcome === 'SUBMITTED' ? 'Uploaded and approved on the bank portal' : 'Portal timed out on upload' }, key());
}
const csv = (rows: string[]) => ['bankTransactionId,endToEndId,direction,amount,currency,valueDate,returnReason', ...rows].join('\n');
function statement(rows: string[], who = 'qs', closingBalance?: { amountMinor: number; date: string }) {
  return treasury.importStatement(as(who), { payingAccountId: account, format: 'CSV', content: csv(rows), ...(closingBalance ? { closingBalance } : {}) }, key());
}

before(async () => {
  platform = new Platform();
  seed = await seedDemoProject(platform);
  const gov = platform.context(seed.users.admin!.auth, `${seed.tenantId}-governance`, { source: 'WEB' });
  const portfolioId = String(platform.ledger.listByTenant(seed.tenantId, 'Portfolio')[0]!.state.id);
  project = structure.createProject(gov, {
    portfolioId, name: 'Stage four yard', sectorType: 'TRANSPORT', assetType: 'Depot yard', location: { continentCode: 'EU', countryCode: 'GB', city: 'Derby' },
    contractValueMinor: 2_000_000_00, currency: 'GBP', plannedStart: '2026-06-01', plannedCompletion: '2027-12-17', startingPhase: 'CONSTRUCTION', startingPhaseReason: 'Contract awarded elsewhere; joins the lifecycle on site',
  }).projectId;
  cost.approveBudget(as('owner'), { version: 'B1', byCostCode: [{ costCode: '2.1', description: 'External works', budgetMinor: 1_500_000_00 }], contingencyMinor: 0, managementReserveMinor: 0, tenderMarginPercent: 8 });
  commercial = authOf(platform, platform.createUser({ tenantId: seed.tenantId, name: 'Comfort Adeyemi', email: 'cm4@meridian.example', roles: ['COMMERCIAL_MANAGER'] }).id);
  finance = authOf(platform, platform.createUser({ tenantId: seed.tenantId, name: 'Priya Nair', email: 'ap4@meridian.example', roles: ['COMMERCIAL_MANAGER'] }).id);
  authoriser = authOf(platform, platform.createUser({ tenantId: seed.tenantId, name: 'Tomasz Wolak', email: 'fd4@meridian.example', roles: ['COMMERCIAL_MANAGER'] }).id);
  const people = platform.users(seed.tenantId).map((user) => ({ id: user.id, status: user.status }));
  const draft = authority.prepareRegister(company(seed.users.owner!.auth), people, {
    delegations: [
      ...['REQUISITION_APPROVAL', 'PURCHASE_ORDER_APPROVAL', 'PAYMENT_APPROVAL'].map((action) => ({ userId: commercial.actorId, action, currency: 'GBP', limitMinor: 1_000_000_00, effectiveFrom: '2026-01-01' })),
      { userId: authoriser.actorId, action: 'PAYMENT_RELEASE', currency: 'GBP', limitMinor: 50_000_00, effectiveFrom: '2026-01-01' },
      { userId: finance.actorId, action: 'PAYMENT_RELEASE', currency: 'GBP', limitMinor: 1_000_00, effectiveFrom: '2026-01-01' },
    ],
    reason: 'Purchasing, payment and release delegation for the yard',
  });
  authority.approveRegister(company(seed.users.admin!.auth), { version: draft.version, hash: draft.hash, note: 'Checked against the board minute' });
});

describe('bank file formats', () => {
  it('checks an IBAN by its check digits and length', () => {
    assert.equal(normaliseIban('gb82 west 1234 5698 7654 32'), 'GB82WEST12345698765432');
    refused(() => normaliseIban('GB82WEST12345698765433'), 'BANK_DETAILS_INVALID');
    refused(() => normaliseIban('GB82WEST1234569876543'), 'BANK_DETAILS_INVALID');
  });

  it('reads a camt.053 statement and refuses one that declares a DTD', () => {
    const xml = `<?xml version="1.0"?><Document xmlns="urn:iso:std:iso:20022:tech:xsd:camt.053.001.08"><BkToCstmrStmt><Stmt><Id>ST-1</Id>
      <Acct><Id><IBAN>GB29NWBK60161331926819</IBAN></Id></Acct>
      <Bal><Tp><CdOrPrtry><Cd>CLBD</Cd></CdOrPrtry></Tp><Amt Ccy="GBP">12500.00</Amt><CdtDbtInd>CRDT</CdtDbtInd><Dt><Dt>2026-12-05</Dt></Dt></Bal>
      <Ntry><Amt Ccy="GBP">4000.00</Amt><CdtDbtInd>DBIT</CdtDbtInd><Sts><Cd>BOOK</Cd></Sts><ValDt><Dt>2026-12-05</Dt></ValDt><AcctSvcrRef>BTX-1</AcctSvcrRef>
        <NtryDtls><TxDtls><Refs><AcctSvcrRef>BTX-1</AcctSvcrRef><EndToEndId>PAY-000001-001</EndToEndId></Refs></TxDtls></NtryDtls></Ntry>
      <Ntry><Amt Ccy="GBP">99.00</Amt><CdtDbtInd>DBIT</CdtDbtInd><Sts><Cd>PDNG</Cd></Sts><ValDt><Dt>2026-12-05</Dt></ValDt><AcctSvcrRef>BTX-2</AcctSvcrRef></Ntry>
      </Stmt></BkToCstmrStmt></Document>`;
    const parsed = parseCamt053(xml);
    assert.equal(parsed.accountIban, 'GB29NWBK60161331926819');
    assert.equal(parsed.closingBalanceMinor, 12_500_00);
    assert.deepEqual(parsed.entries, [{ bankTransactionId: 'BTX-1', endToEndId: 'PAY-000001-001', direction: 'DEBIT', amountMinor: 4_000_00, currency: 'GBP', valueDate: '2026-12-05' }], 'a pending entry is not settlement');
    refused(() => parseCamt053(`<!DOCTYPE x [<!ENTITY e SYSTEM "file:///etc/passwd">]>${xml}`), 'STATEMENT_UNSAFE');
  });
});

describe('the module', () => {
  it('is private: treasury is refused without it, and the ERP route still works', () => {
    refused(() => treasury.bankAccounts(company(finance)), 'MODULE_NOT_GRANTED');
    refused(() => treasury.treasuryRegister(as('qs')), 'MODULE_NOT_GRANTED');
    const payableId = payableFor('SUP-NORTHSTONE', '10');
    refused(() => clear(payableId, 'CONSTRUX'), 'MODULE_NOT_GRANTED');
    const cleared = clear(payableId, 'ERP', 'AP-ERP-1');
    assert.equal(cleared.route, 'ERP');
    platform.setModuleGrant({ moduleId: 'TREASURY_EVM', tenantId: seed.tenantId, status: 'ACTIVE', reason: 'Treasury test', decidedBy: seed.users.operator!.id });
  });
});

describe('finance review', () => {
  let payableId: string;
  it('is by somebody other than the payment approver, against the approval it was shown', () => {
    payableId = payableFor('SUP-NORTHSTONE', '20');
    const payable = open(payableId);
    assert.equal(payable.state, 'NOT_REVIEWED');
    refused(() => payables.reviewPayable(ctxOf(commercial), payableId, { decision: 'ACCEPT', note: 'Mine', approvalHash: payable.approval.hash, erpLiabilityId: 'AP-1', route: 'ERP' }, key()), 'FINANCE_SAME_PERSON');
    refused(() => payables.reviewPayable(ctxOf(finance), payableId, { decision: 'ACCEPT', note: 'Fine', approvalHash: 'sha256:old', erpLiabilityId: 'AP-1', route: 'ERP' }, key()), 'FINANCE_APPROVAL_STALE');
    refused(() => payables.reviewPayable(ctxOf(finance), payableId, { decision: 'ACCEPT', note: 'Fine', approvalHash: payable.approval.hash, erpLiabilityId: 'AP-ERP-1', route: 'ERP' }, key()), 'FINANCE_ERP_LIABILITY_TAKEN');
    refused(() => payables.reviewPayable(ctxOf(finance), payableId, { decision: 'ACCEPT', note: 'Fine', approvalHash: payable.approval.hash, erpLiabilityId: 'AP-2', vatMinor: 999_999_00, route: 'ERP' }, key()), 'FINANCE_VAT_EXCEEDS_INVOICE');
  });

  it('derives the CIS deduction from the verification on file, never from an asserted rate', () => {
    const payable = open(payableId);
    const review = payables.reviewPayable(ctxOf(finance), payableId, { decision: 'ACCEPT', note: 'Labour-only element confirmed with site', approvalHash: payable.approval.hash, erpLiabilityId: 'AP-2', vatMinor: 400_00, cis: { applies: true, materialsMinor: 500_00 }, route: 'ERP' }, key());
    assert.equal(review.obligationMinor, 2_000_00);
    assert.equal(review.cis.status, 'UNVERIFIED', 'nobody recorded a verification on this project, so the higher rate');
    assert.equal(review.cis.labourMinor, 1_500_00, 'materials and VAT are never deducted from');
    assert.equal(review.cis.deductionMinor, 450_00);
    assert.equal(review.cashMinor, 2_000_00 + 400_00 - 450_00);
  });

  it('settles an ERP-route payable from the ERP’s file once per settlement reference, never past what is open', () => {
    const file = (amount: string, ref: string) => ['erpLiabilityId,settlementRef,amount,currency,paidOn', `AP-2,${ref},${amount},GBP,${today()}`].join('\n');
    assert.equal(payables.importErpSettlements(ctxOf(finance), { format: 'CSV', csv: file('1000.00', 'ERP-PAY-1') }, key()).outcomes[0]!.outcome, 'RECORDED');
    assert.equal(payables.importErpSettlements(ctxOf(finance), { format: 'CSV', csv: file('1000.00', 'ERP-PAY-1') }, key()).outcomes[0]!.outcome, 'DUPLICATE');
    const over = payables.importErpSettlements(ctxOf(finance), { format: 'CSV', csv: file('5000.00', 'ERP-PAY-2') }, key()).outcomes[0]!;
    assert.equal(over.outcome, 'REFUSED');
    assert.equal(open(payableId).settledMinor, 1_000_00);
    assert.equal(open(payableId).state, 'PART_PAID');
    const exported = payables.payablesCsv(ctxOf(finance));
    assert.match(exported.split('\r\n')[0]!, /^erpLiabilityId,payableId/);
    assert.ok(exported.includes('AP-2,'));
  });
});

describe('supplier bank details', () => {
  it('are recorded by one person and verified by another, with a second factor; reads never show the account', () => {
    platform.setModuleGrant({ moduleId: 'TREASURY_EVM', tenantId: seed.tenantId, status: 'ACTIVE', reason: 'Treasury test', decidedBy: seed.users.operator!.id });
    refused(() => treasury.proposeBankDetails(company(seed.users.qs!.auth), { supplierPartyId: 'SUP-NORTHSTONE', accountName: 'Northstone Civils Ltd', scheme: 'IBAN', currency: 'GBP', iban: 'GB82WEST12345698765433', source: { method: 'SUPPLIER_LETTER', evidenceHash: evidence('letter'), note: 'Letter from their FD' } }, key()), 'BANK_DETAILS_INVALID');
    treasury.proposeBankDetails(company(seed.users.qs!.auth), { supplierPartyId: 'SUP-NORTHSTONE', accountName: 'Northstone Civils Ltd', scheme: 'GB', currency: 'GBP', sortCode: '20-00-00', accountNumber: '55779911', source: { method: 'SUPPLIER_LETTER', evidenceHash: evidence('letter'), note: 'Letter from their FD, 1 December' } }, key());
    const ref = `${seed.tenantId}:SUP-NORTHSTONE`;
    const decide = (auth: AuthContext) => treasury.decideBankDetails(company(auth, v('SupplierBankAccount', ref)), 'SUP-NORTHSTONE', { version: 1, decision: 'VERIFY', method: 'CALL_BACK_TO_KNOWN_CONTACT', contact: 'Their FD on the number in our 2024 subcontract file', evidenceHash: evidence('call note'), note: 'Confirmed sort code and account by phone' }, key());
    refused(() => decide(seed.users.qs!.auth), 'ACCESS_DENIED');
    refused(() => decide(withoutMfa(finance)), 'STRONG_AUTH_REQUIRED');
    const verified = decide(finance);
    assert.equal(verified.versions[0]!.status, 'VERIFIED');
    assert.equal(treasury.currentBeneficiary(as('qs'), 'SUP-NORTHSTONE')!.masked, '20-••-•• ••••9911');
    const read = JSON.stringify(treasury.bankAccounts(company(finance)));
    assert.ok(!read.includes('55779911') && !read.includes('sealed'), 'the account number never leaves the server on a read');

    treasury.proposeBankDetails(company(seed.users.qs!.auth), { supplierPartyId: 'SUP-CALDER', accountName: 'Calder Construction Ltd', scheme: 'IBAN', currency: 'GBP', iban: 'GB33BUKB20201555555555', bic: 'BUKBGB22', source: { method: 'ONBOARDING_FORM', evidenceHash: evidence('form'), note: 'Onboarding form, signed' } }, key());
    treasury.decideBankDetails(company(finance, v('SupplierBankAccount', `${seed.tenantId}:SUP-CALDER`)), 'SUP-CALDER', { version: 1, decision: 'VERIFY', method: 'CONFIRMATION_OF_PAYEE', contact: 'CoP full match returned by our bank', evidenceHash: evidence('cop'), note: 'Full match' }, key());
  });

  it('the company’s paying account is registered by the owner or an administrator', () => {
    refused(() => treasury.registerPayingAccount(company(finance), { name: 'Main', debtorName: 'Meridian Build Ltd', iban: 'GB29NWBK60161331926819', bic: 'NWBKGB2L', currency: 'GBP' }, key()), 'TREASURY_GOVERNANCE');
    account = treasury.registerPayingAccount(company(seed.users.owner!.auth), { name: 'Main', debtorName: 'Meridian Build Ltd', iban: 'GB29NWBK60161331926819', bic: 'NWBKGB2L', currency: 'GBP' }, key()).id;
  });
});

describe('batches', () => {
  let p1: string;
  let p2: string;
  it('lock amounts against open balances: two batches never consume the same balance (PAY03)', () => {
    p1 = payableFor('SUP-NORTHSTONE', '100');
    p2 = payableFor('SUP-CALDER', '30');
    refused(() => batch([{ payableId: p1, amountMinor: 1 }]), 'PAYABLE_NOT_PAYABLE');
    clear(p1);
    clear(p2);
    const first = batch([{ payableId: p1, amountMinor: 4_000_00 }]);
    assert.equal(first.instructions[0]!.state, 'RESERVED');
    assert.equal(open(p1).openMinor, 6_000_00);
    refused(() => batch([{ payableId: p1, amountMinor: 6_000_01 }]), 'PAYMENT_OVER_ALLOCATION');
    const second = batch([{ payableId: p1, amountMinor: 6_000_00 }]);
    refused(() => batch([{ payableId: p1, amountMinor: 1 }]), 'PAYMENT_OVER_ALLOCATION');
    treasury.cancelBatch(as('qs', v('PaymentBatch', second.id)), second.id, { reason: 'Paying the rest next week' }, key());
    assert.equal(open(p1).openMinor, 6_000_00, 'a cancelled batch hands its reservation back');
    refused(() => treasury.cancelBatch(as('qs', v('PaymentBatch', second.id)), second.id, { reason: 'Again' }, key()), 'BATCH_STATE');
  });

  it('is authorised by somebody else, with a second factor, within a release limit (PAY01)', () => {
    const [first] = treasury.batches(as('qs')).filter((entry) => entry.status === 'PREPARED');
    refused(() => authorised(first!.id, seed.users.qs!.auth), 'ACCESS_DENIED');
    const maker = authOf(platform, platform.createUser({ tenantId: seed.tenantId, name: 'Self Authoriser', email: 'self4@meridian.example', roles: ['COMMERCIAL_MANAGER'] }).id);
    const own = treasury.prepareBatch(ctxOf(maker), { payingAccountId: account, executionDate: today(), allocations: [{ payableId: p2, amountMinor: 1_000_00 }] }, key());
    refused(() => authorised(own.id, maker), 'TREASURY_SAME_PERSON');
    treasury.cancelBatch(ctxOf(maker, v('PaymentBatch', own.id)), own.id, { reason: 'Prepared to test separation' }, key());
    refused(() => authorised(first!.id, withoutMfa(authoriser)), 'STRONG_AUTH_REQUIRED');
    refused(() => authorised(first!.id, finance), 'AUTHORITY_LIMIT_EXCEEDED');
    assert.ok(platform.ledger.listByTenant(seed.tenantId, 'AuthorityRefusal').some((record) => record.state.subject === first!.reference), 'the refusal is on the record');
    const done = authorised(first!.id);
    assert.equal(done.status, 'AUTHORISED');
    assert.equal(done.instructions[0]!.state, 'AUTHORISED');
  });

  it('produces an ISO 20022 file that downloads identically every time', () => {
    const [first] = treasury.batches(as('qs')).filter((entry) => entry.status === 'AUTHORISED');
    const one = treasury.bankFile(as('qs'), first!.id);
    const two = treasury.bankFile(as('qs'), first!.id);
    assert.ok(one.bytes.equals(two.bytes));
    const xml = one.bytes.toString('utf8');
    assert.match(xml, /pain\.001\.001\.09/);
    assert.match(xml, new RegExp(`<EndToEndId>${first!.instructions[0]!.endToEndId}</EndToEndId>`));
    assert.match(xml, /<InstdAmt Ccy="GBP">4000\.00<\/InstdAmt>/);
    assert.match(xml, /<MmbId>200000<\/MmbId>.*<Id>55779911<\/Id>/s, 'the account is opened only into the file');
    assert.match(xml, /<BtchBookg>false<\/BtchBookg>/);
    assert.equal(platform.ledger.listByTenant(seed.tenantId, 'BankFileDownload').length, 2, 'each download is recorded');
    assert.ok(!JSON.stringify(treasury.treasuryRegister(as('qs'))).includes('55779911'));
  });

  it('stops a release when the beneficiary changes after clearance, until finance clears it again (PAY01)', () => {
    const calderBatch = batch([{ payableId: p2, amountMinor: 3_000_00 }]);
    authorised(calderBatch.id);
    const ref = `${seed.tenantId}:SUP-CALDER`;
    treasury.proposeBankDetails(company(seed.users.qs!.auth, v('SupplierBankAccount', ref)), { supplierPartyId: 'SUP-CALDER', accountName: 'Calder Construction Ltd', scheme: 'IBAN', currency: 'GBP', iban: 'GB82WEST12345698765432', bic: 'WESTGB22', source: { method: 'SUPPLIER_EMAIL', evidenceHash: evidence('email'), note: 'Email saying they changed bank' } }, key());
    assert.equal(treasury.currentBeneficiary(as('qs'), 'SUP-CALDER')!.version, 1, 'a proposal changes nothing until verified');
    treasury.decideBankDetails(company(finance, v('SupplierBankAccount', ref)), 'SUP-CALDER', { version: 2, decision: 'VERIFY', method: 'CALL_BACK_TO_KNOWN_CONTACT', contact: 'Calder accounts on the number from the 2023 framework file', evidenceHash: evidence('call 2'), note: 'Change of bank confirmed' }, key());
    refused(() => released(calderBatch.id), 'BENEFICIARY_OR_CLEARANCE_CHANGED');
    assert.equal(open(p2).beneficiaryCurrent, false);
    refused(() => batch([{ payableId: p2, amountMinor: 1_00 }]), 'PAYABLE_NOT_PAYABLE');
    treasury.cancelBatch(as('qs', v('PaymentBatch', calderBatch.id)), calderBatch.id, { reason: 'Beneficiary changed after authorisation' }, key());
    const renewed = clear(p2, 'CONSTRUX', 'AP-CALDER-1');
    assert.equal(renewed.beneficiary!.version, 2);
    assert.equal(renewed.round, 2);
  });
});

describe('the bank', () => {
  it('a timed-out upload stays reserved and is retried with the same reference; repeated callbacks and statements post once (PAY02)', () => {
    const [first] = treasury.batches(as('qs')).filter((entry) => entry.status === 'AUTHORISED');
    const e2e = first!.instructions[0]!.endToEndId;
    let after = released(first!.id, 'UNKNOWN');
    assert.equal(after.instructions[0]!.state, 'UNKNOWN');
    assert.equal(open(after.instructions[0]!.allocations[0]!.payableId).inFlightMinor, 4_000_00, 'still reserved');
    after = released(first!.id, 'SUBMITTED');
    assert.equal(after.instructions[0]!.endToEndId, e2e, 'the same end-to-end reference');
    const event = { instructionId: e2e, eventId: 'PSR-1', status: 'BANK_ACCEPTED', evidenceHash: evidence('psr') };
    assert.equal(treasury.recordBankEvent(as('qs'), first!.id, event, key()).outcome, 'APPLIED');
    assert.equal(treasury.recordBankEvent(as('qs'), first!.id, event, key()).outcome, 'DUPLICATE');
    const settled = statement([`BTX-100,${e2e},DEBIT,4000.00,GBP,${today()},`]);
    assert.equal(settled.lines[0]!.outcome, 'SETTLED');
    refused(() => statement([`BTX-100,${e2e},DEBIT,4000.00,GBP,${today()},`]), 'STATEMENT_ALREADY_IMPORTED');
    const repeated = statement([`BTX-100,${e2e},DEBIT,4000.00,GBP,${today()},`, `BTX-OTHER,,DEBIT,12.00,GBP,${today()},`]);
    assert.deepEqual(repeated.lines.map((line) => line.outcome), ['DUPLICATE', 'UNRELATED']);
    const instruction = treasury.batches(as('qs')).find((entry) => entry.id === first!.id)!.instructions[0]!;
    assert.equal(instruction.state, 'RECONCILED', 'imported by somebody other than the authoriser');
    assert.equal(instruction.history.filter((entry) => entry.state === 'SETTLED').length, 1, 'one settlement posting');
    assert.equal(open(instruction.allocations[0]!.payableId).settledMinor, 4_000_00);
    const late = treasury.recordBankEvent(as('qs'), first!.id, { ...event, eventId: 'PSR-2', status: 'REJECTED', reason: 'Late report' }, key());
    assert.equal(late.outcome, 'STALE', 'a contradicting report after settlement changes nothing');
  });

  it('£4,000 settled against £10,000 leaves £6,000; returned, it is £10,000 again with the original kept (PAY04)', () => {
    const [first] = treasury.batches(as('qs')).filter((entry) => entry.instructions[0]!.state === 'RECONCILED');
    const instruction = first!.instructions[0]!;
    const payableId = instruction.allocations[0]!.payableId;
    assert.equal(open(payableId).openMinor, 6_000_00);
    assert.equal(open(payableId).state, 'PART_PAID');
    const back = statement([`BTX-RTN-1,${instruction.endToEndId},CREDIT,4000.00,GBP,${today()},AC04`]);
    assert.equal(back.lines[0]!.outcome, 'RETURNED');
    const after = open(payableId);
    assert.equal(after.openMinor, 10_000_00);
    assert.equal(after.settledMinor, 0);
    assert.equal(after.returnedMinor, 4_000_00);
    assert.equal(after.needsClearance, true, 'paid again only with renewed clearance');
    const kept = treasury.batches(as('qs')).find((entry) => entry.id === first!.id)!.instructions[0]!;
    assert.equal(kept.state, 'RETURNED');
    assert.equal(kept.settlement!.bankTransactionId, 'BTX-100', 'the original payment stays in the history');
    assert.equal(kept.return!.reason, 'AC04');
    refused(() => batch([{ payableId, amountMinor: 10_000_00 }]), 'PAYABLE_NOT_PAYABLE');
    clear(payableId);
    const reissue = batch([{ payableId, amountMinor: 10_000_00 }]);
    assert.deepEqual(reissue.instructions[0]!.reissueOf, [kept.id], 'linked to the payment it replaces');
  });

  it('progresses instructions independently when the bank takes only part of a batch (PAY03)', () => {
    const reissue = treasury.batches(as('qs')).find((entry) => entry.status === 'PREPARED')!;
    treasury.cancelBatch(as('qs', v('PaymentBatch', reissue.id)), reissue.id, { reason: 'Combined into the month-end run' }, key());
    const p3 = payableFor('SUP-NORTHSTONE', '5');
    clear(p3);
    const calder = payables.payables(ctxOf(finance)).find((entry) => entry.supplierPartyId === 'SUP-CALDER' && entry.state === 'UNPAID')!;
    const run = batch([{ payableId: p3, amountMinor: 500_00 }, { payableId: calder.id, amountMinor: 3_000_00 }]);
    assert.equal(run.count, 2);
    authorised(run.id);
    released(run.id);
    const [north, cald] = run.instructions;
    treasury.recordBankEvent(as('qs'), run.id, { instructionId: cald!.endToEndId, eventId: 'PSR-REJ', status: 'REJECTED', reason: 'AC01 account identifier incorrect', evidenceHash: evidence('rej') }, key());
    statement([`BTX-200,${north!.endToEndId},DEBIT,500.00,GBP,${today()},`]);
    const states = treasury.batches(as('qs')).find((entry) => entry.id === run.id)!.instructions.map((entry) => entry.state);
    assert.deepEqual(states, ['RECONCILED', 'REJECTED']);
    assert.equal(open(calder.id).openMinor, 3_000_00, 'the rejected payment’s amount is open again');
    assert.equal(open(calder.id).needsClearance, true);
    assert.equal(open(p3).state, 'PAID');
  });

  it('sends a mismatch to somebody other than the importer; a short settlement needs a release limit and the rest stays open', () => {
    const p4 = payableFor('SUP-NORTHSTONE', '8');
    clear(p4);
    const run = batch([{ payableId: p4, amountMinor: 800_00 }]);
    authorised(run.id);
    released(run.id);
    const e2e = run.instructions[0]!.endToEndId;
    const imported = statement([`BTX-300,${e2e},DEBIT,750.00,GBP,${today()},`]);
    const line = imported.lines[0]!;
    assert.equal(line.outcome, 'EXCEPTION');
    assert.match(line.exception!.reason, /amount is 75000, not 80000/);
    refused(() => treasury.resolveStatementLine(as('qs', v('BankStatement', imported.id)), imported.id, line.entryId, { decision: 'SETTLE', reason: 'Bank deducted a fee from the payment' }, key()), 'ACCESS_DENIED');
    refused(() => treasury.resolveStatementLine(ctxOf(commercial, v('BankStatement', imported.id)), imported.id, line.entryId, { decision: 'SETTLE', reason: 'Bank deducted a fee from the payment' }, key()), 'AUTHORITY_MISSING');
    const resolved = treasury.resolveStatementLine(ctxOf(authoriser, v('BankStatement', imported.id)), imported.id, line.entryId, { decision: 'SETTLE', reason: 'Bank deducted a £50 charge in transit; supplier informed' }, key());
    assert.equal(resolved.lines[0]!.exception!.status, 'RESOLVED');
    assert.equal(open(p4).settledMinor, 750_00);
    assert.equal(open(p4).openMinor, 50_00, 'the shortfall stays open');
  });

  it('refuses authorisation the last statement shows cannot be funded', () => {
    statement([], 'qs', { amountMinor: 100_00, date: today() });
    const p5 = payableFor('SUP-NORTHSTONE', '3');
    clear(p5);
    const run = batch([{ payableId: p5, amountMinor: 300_00 }]);
    refused(() => authorised(run.id), 'FUNDS_INSUFFICIENT');
  });
});

describe('remittances', () => {
  it('a supplier sees its own settled payments, a returned one marked returned, and nobody else’s (SEC01)', () => {
    const northstone = authOf(platform, platform.createUser({ tenantId: seed.tenantId, name: 'Northstone accounts', email: 'ar4@northstone.example', roles: ['SUPPLIER'], partyId: 'SUP-NORTHSTONE' }).id);
    const calder = authOf(platform, platform.createUser({ tenantId: seed.tenantId, name: 'Calder accounts', email: 'ar4@calder.example', roles: ['SUPPLIER'], partyId: 'SUP-CALDER' }).id);
    const own = treasury.remittances(ctxOf(northstone));
    assert.ok(own.length >= 2);
    assert.ok(own.every((entry) => entry.supplierPartyId === 'SUP-NORTHSTONE'));
    assert.ok(own.some((entry) => entry.status === 'RETURNED' && entry.returnedOn));
    assert.deepEqual(treasury.remittances(ctxOf(calder)), [], 'Calder was never paid, and sees none of Northstone’s');
    refused(() => treasury.treasuryRegister(ctxOf(calder)), 'ACCESS_DENIED');
    refused(() => payables.payables(ctxOf(calder)), 'ACCESS_DENIED');
  });

  it('exports settlements for the ERP and takes its postings back against the end-to-end reference', () => {
    const exported = treasury.settlementsCsv(ctxOf(finance));
    assert.match(exported, /^erpLiabilityId,endToEndId/);
    const paid = treasury.batches(as('qs')).flatMap((entry) => entry.instructions).find((entry) => entry.state === 'RECONCILED' && entry.amountMinor === 500_00)!;
    const row = ['erpLiabilityId,settlementRef,amount,currency,paidOn,endToEndId', `${paid.allocations[0]!.erpLiabilityId},ERP-SET-9,500.00,GBP,${today()},${paid.endToEndId}`].join('\n');
    assert.equal(payables.importErpSettlements(ctxOf(finance), { format: 'CSV', csv: row }, key()).outcomes[0]!.outcome, 'CONFIRMED');
    assert.equal(payables.importErpSettlements(ctxOf(finance), { format: 'CSV', csv: row }, key()).outcomes[0]!.outcome, 'DUPLICATE');
    assert.ok(treasury.settlementsCsv(ctxOf(finance)).includes('ERP-SET-9'));
  });
});

describe('CIS follows the money', () => {
  it('records the deduction when the ERP settles, in proportion, and in full once paid in full', () => {
    const payableId = payableFor('SUP-NORTHSTONE', '12');
    const payable = open(payableId);
    const review = payables.reviewPayable(ctxOf(finance), payableId, { decision: 'ACCEPT', note: 'Labour-only element confirmed', approvalHash: payable.approval.hash, erpLiabilityId: 'AP-CIS-1', vatMinor: 0, cis: { applies: true, materialsMinor: 200_00 }, route: 'ERP' }, key());
    assert.equal(review.cis.deductionMinor, 300_00, '30% of the £1,000 labour, with no verification on file');
    assert.equal(review.cashMinor, 900_00);
    const file = (amount: string, ref: string) => ['erpLiabilityId,settlementRef,amount,currency,paidOn', `AP-CIS-1,${ref},${amount},GBP,${today()}`].join('\n');
    payables.importErpSettlements(ctxOf(finance), { format: 'CSV', csv: file('300.00', 'ERP-CIS-1') }, key());
    const cis = () => platform.ledger.list(project, 'CISPayment').map((record) => record.state as { payableId?: string; grossMinor: number; deductionMinor: number; settledCashMinor?: number }).filter((entry) => entry.payableId === payableId);
    assert.deepEqual(cis().map((entry) => [entry.grossMinor, entry.deductionMinor]), [[400_00, 100_00]], 'a third of the cash is a third of the gross and of the deduction');
    payables.importErpSettlements(ctxOf(finance), { format: 'CSV', csv: file('300.00', 'ERP-CIS-1') }, key());
    assert.equal(cis().length, 1, 'a re-sent settlement records nothing twice');
    payables.importErpSettlements(ctxOf(finance), { format: 'CSV', csv: file('600.00', 'ERP-CIS-2') }, key());
    assert.equal(cis().reduce((sum, entry) => sum + entry.grossMinor, 0), 1_200_00);
    assert.equal(cis().reduce((sum, entry) => sum + entry.deductionMinor, 0), 300_00, 'paid in full: exactly what was withheld');
  });

  it('reverses the deduction when a treasury payment comes back, in the month it came back', () => {
    statement([`BTX-INTEREST-1,,CREDIT,1.00,GBP,${today()},`], 'qs', { amountMinor: 1_000_000_00, date: today() });
    const payableId = payableFor('SUP-NORTHSTONE', '6');
    const payable = open(payableId);
    payables.reviewPayable(ctxOf(finance), payableId, { decision: 'ACCEPT', note: 'Labour only', approvalHash: payable.approval.hash, erpLiabilityId: 'AP-CIS-2', vatMinor: 0, cis: { applies: true }, route: 'CONSTRUX' }, key());
    const run = batch([{ payableId, amountMinor: 420_00 }]);
    authorised(run.id);
    released(run.id);
    const e2e = run.instructions[0]!.endToEndId;
    statement([`BTX-CIS-1,${e2e},DEBIT,420.00,GBP,${today()},`]);
    const entries = () => platform.ledger.list(project, 'CISPayment').map((record) => record.state as { payableId?: string; grossMinor: number; deductionMinor: number; reverses?: string }).filter((entry) => entry.payableId === payableId);
    assert.deepEqual(entries().map((entry) => entry.deductionMinor), [180_00]);
    statement([`BTX-CIS-RTN,${e2e},CREDIT,420.00,GBP,${today()},AC04`]);
    assert.deepEqual(entries().map((entry) => entry.deductionMinor), [180_00, -180_00], 'the original stays; a reversal takes it back');
    assert.ok(entries()[1]!.reverses);
  });
});

describe('pain.002 status reports', () => {
  const report = (originalMessageId: string, messageId: string, body: string) =>
    `<?xml version="1.0" encoding="UTF-8"?><Document xmlns="urn:iso:std:iso:20022:tech:xsd:pain.002.001.10"><CstmrPmtStsRpt>` +
    `<GrpHdr><MsgId>${messageId}</MsgId><CreDtTm>2026-12-05T09:00:00</CreDtTm></GrpHdr>${body.replace('{ORIG}', `<OrgnlMsgId>${originalMessageId}</OrgnlMsgId><OrgnlMsgNmId>pain.001.001.09</OrgnlMsgNmId>`)}</CstmrPmtStsRpt></Document>`;
  const tx = (e2e: string, status: string, statusId: string, reason = '') =>
    `<TxInfAndSts><StsId>${statusId}</StsId><OrgnlEndToEndId>${e2e}</OrgnlEndToEndId><TxSts>${status}</TxSts>${reason ? `<StsRsnInf><Rsn><Cd>${reason}</Cd></Rsn><AddtlInf>Account closed</AddtlInf></StsRsnInf>` : ''}</TxInfAndSts>`;
  const states = (id: string) => treasury.batches(as('qs')).find((entry) => entry.id === id)!.instructions.map((entry) => entry.state);

  it('records each payment’s status from the file, a rejection with its reason, and a re-sent file once', () => {
    const run = batch([{ payableId: (() => { const id = payableFor('SUP-NORTHSTONE', '2'); clear(id); return id; })(), amountMinor: 200_00 }, { payableId: (() => { const id = payableFor('SUP-CALDER', '3'); clear(id); return id; })(), amountMinor: 300_00 }]);
    authorised(run.id);
    refused(() => treasury.importStatusReport(as('qs'), { content: report(run.reference, 'PSR-A', `<OrgnlGrpInfAndSts>{ORIG}</OrgnlGrpInfAndSts>`) }, key()), 'STATUS_REPORT_MALFORMED');
    refused(() => treasury.importStatusReport(as('qs'), { content: report(run.reference, 'PSR-A', `<OrgnlGrpInfAndSts>{ORIG}<GrpSts>ACCP</GrpSts></OrgnlGrpInfAndSts>`) }, key()), 'BATCH_STATE');
    released(run.id);
    const [a, b] = run.instructions;
    const content = report(run.reference, 'PSR-B', `<OrgnlGrpInfAndSts>{ORIG}<GrpSts>PART</GrpSts></OrgnlGrpInfAndSts><OrgnlPmtInfAndSts><OrgnlPmtInfId>${run.reference}</OrgnlPmtInfId>${tx(a!.endToEndId, 'ACSC', 'S-1')}${tx(b!.endToEndId, 'RJCT', 'S-2', 'AC04')}${tx('NOT-OURS-001', 'ACCP', 'S-3')}</OrgnlPmtInfAndSts>`);
    const imported = treasury.importStatusReport(as('qs'), { content }, key());
    assert.deepEqual(imported.outcomes.map((entry) => `${entry.code}:${entry.outcome}`), ['ACSC:APPLIED', 'RJCT:APPLIED', 'ACCP:NOT_IN_FILE']);
    assert.deepEqual(states(run.id), ['BANK_ACCEPTED', 'REJECTED'], 'accepted, not settled: settlement comes only from a statement');
    assert.equal(imported.outcomes[1]!.reason, 'AC04: Account closed');
    assert.deepEqual(treasury.importStatusReport(as('qs'), { content }, key()).outcomes.slice(0, 2).map((entry) => entry.outcome), ['DUPLICATE', 'DUPLICATE']);
    refused(() => treasury.importStatusReport(as('qs'), { content: report('PAY-NOPE', 'PSR-C', `<OrgnlGrpInfAndSts>{ORIG}<GrpSts>ACCP</GrpSts></OrgnlGrpInfAndSts>`) }, key()), 'STATUS_REPORT_UNMATCHED');
    refused(() => treasury.importStatusReport(as('qs'), { content: `<!DOCTYPE x [<!ENTITY e "x">]>${content}` }, key()), 'STATUS_REPORT_UNSAFE');
    refused(() => treasury.importStatusReport(as('siteManager'), { content }, key()), 'ACCESS_DENIED');
  });

  it('applies a status for the whole file to every payment, and a pending one changes nothing', () => {
    const run = batch([{ payableId: (() => { const id = payableFor('SUP-NORTHSTONE', '4'); clear(id); return id; })(), amountMinor: 400_00 }]);
    authorised(run.id);
    released(run.id);
    const pending = treasury.importStatusReport(as('qs'), { content: report(run.reference, 'PSR-D', `<OrgnlGrpInfAndSts>{ORIG}<GrpSts>PDNG</GrpSts></OrgnlGrpInfAndSts>`) }, key());
    assert.deepEqual(pending.outcomes.map((entry) => entry.outcome), ['PENDING']);
    assert.deepEqual(states(run.id), ['SUBMITTED']);
    const rejected = treasury.importStatusReport(as('qs'), { content: report(run.reference, 'PSR-E', `<OrgnlGrpInfAndSts>{ORIG}<GrpSts>RJCT</GrpSts><StsRsnInf><Rsn><Cd>FF01</Cd></Rsn></StsRsnInf></OrgnlGrpInfAndSts>`) }, key());
    assert.deepEqual(rejected.outcomes.map((entry) => `${entry.outcome}:${entry.reason}`), ['APPLIED:FF01']);
    assert.deepEqual(states(run.id), ['REJECTED']);
  });
});

describe('files a treasury step rests on', () => {
  it('are recorded as platform evidence, so their bytes can be uploaded: bank details, release, a bank status entered by hand, an invoice', () => {
    const held = (hash: string) => findByHashInProject(platform.ledger, project, hash) !== undefined;
    const batches = treasury.batches(as('qs'));
    const release = batches.flatMap((entry) => entry.releases).at(-1)!;
    assert.ok(held(release.evidenceHash), 'the release confirmation');
    const manual = batches.flatMap((entry) => entry.instructions).flatMap((entry) => entry.history).find((entry) => entry.source === 'BANK_EVENT' && !String(entry.eventId ?? '').startsWith('pain002:'));
    assert.ok(manual && held(String(manual.evidenceHash)), 'a bank status entered by hand');
    const imported = batches.flatMap((entry) => entry.instructions).flatMap((entry) => entry.history).find((entry) => String(entry.eventId ?? '').startsWith('pain002:'));
    assert.ok(imported && !held(String(imported.evidenceHash)), 'an imported report was carried in the request; there is no file to upload');
    // Bank details are company records, proposed in the company's context; the upload route finds a file by tenancy.
    assert.ok(findByHash(platform.ledger, seed.tenantId, evidence('email')), 'where bank details came from');
    assert.ok(payments.paymentRequests(as('qs')).every((request) => held(request.document.hash)), 'every payment request document');
  });
});

describe('the bank’s same-day cut-off', () => {
  it('is read in the bank’s own zone, summer time included', () => {
    const london = { cutOff: { time: '15:30', timeZone: 'Europe/London' } };
    assert.equal(treasury.cutOffPassed(london, '2026-12-05', new Date('2026-12-05T15:29:00Z'))!.passed, false);
    assert.equal(treasury.cutOffPassed(london, '2026-12-05', new Date('2026-12-05T15:30:00Z'))!.passed, true);
    assert.equal(treasury.cutOffPassed(london, '2026-12-06', new Date('2026-12-05T23:00:00Z'))!.passed, false, 'tomorrow is not affected');
    assert.equal(treasury.cutOffPassed(london, '2026-07-01', new Date('2026-07-01T14:45:00Z'))!.passed, true, '14:45 UTC is 15:45 in London in summer');
    assert.equal(treasury.cutOffPassed({}, '2026-12-05'), undefined, 'no cut-off recorded, no check');
  });

  it('is set by the owner, and stops a same-day batch being authorised after it', () => {
    refused(() => treasury.setPayingAccountCutOff(company(finance), account, { cutOffTime: '15:30' }, key()), 'TREASURY_GOVERNANCE');
    refused(() => treasury.setPayingAccountCutOff(company(seed.users.owner!.auth), account, { cutOffTime: '3pm' }, key()), 'TREASURY_FIELD_REQUIRED');
    refused(() => treasury.setPayingAccountCutOff(company(seed.users.owner!.auth), account, { cutOffTime: '15:30', cutOffTimeZone: 'Mars/Olympus' }, key()), 'TREASURY_FIELD_REQUIRED');
    // Midnight: every moment of today is after it, so the check is not at the mercy of the clock the test runs at.
    assert.deepEqual(treasury.setPayingAccountCutOff(company(seed.users.owner!.auth), account, { cutOffTime: '00:00', cutOffTimeZone: 'UTC' }, key()).cutOff, { time: '00:00', timeZone: 'UTC' });
    const p9 = payableFor('SUP-NORTHSTONE', '9');
    clear(p9);
    const run = batch([{ payableId: p9, amountMinor: 900_00 }]);
    refused(() => authorised(run.id), 'BATCH_CUTOFF_PASSED');
    assert.equal(treasury.setPayingAccountCutOff(company(seed.users.owner!.auth), account, {}, key()).cutOff, undefined, 'cleared');
    assert.equal(authorised(run.id).status, 'AUTHORISED');
  });
});

describe('a supplier proposing its own bank details', () => {
  it('records them as entered through its own sign-in, for its own party only, unused until the company verifies them', () => {
    const supplier = authOf(platform, platform.createUser({ tenantId: seed.tenantId, name: 'Northstone treasury', email: 'treasury@northstone.example', roles: ['SUPPLIER'], partyId: 'SUP-NORTHSTONE' }).id);
    const mine = treasury.ownBankDetails(company(supplier));
    assert.ok(mine.versions.length > 0 && mine.version !== null);
    assert.ok(mine.versions.every((entry) => !('sealed' in entry) && !('decision' in entry)), 'masked, and no word on how the company verified them');
    const input = (partyId: string, method = 'SUPPLIER_PORTAL') => ({ supplierPartyId: partyId, accountName: 'Northstone Aggregates Ltd', scheme: 'GB', currency: 'GBP', sortCode: '20-00-00', accountNumber: '55779911', source: { method, evidenceHash: evidence('new bank letter'), note: 'New account from 1 January' } });
    refused(() => treasury.proposeBankDetails(company(supplier, mine.version!), input('SUP-CALDER'), key()), 'SUPPLIER_SCOPE');
    refused(() => treasury.proposeBankDetails(company(supplier, mine.version!), input('SUP-NORTHSTONE', 'SUPPLIER_LETTER'), key()), 'TREASURY_FIELD_REQUIRED');
    refused(() => treasury.proposeBankDetails(company(finance, mine.version!), input('SUP-NORTHSTONE'), key()), 'TREASURY_FIELD_REQUIRED');
    const proposed = treasury.proposeBankDetails(company(supplier, mine.version!), input('SUP-NORTHSTONE'), key());
    const latest = proposed.versions.at(-1)!;
    assert.deepEqual([latest.status, latest.source.method], ['PROPOSED', 'SUPPLIER_PORTAL']);
    assert.notEqual(treasury.currentBeneficiary(as('qs'), 'SUP-NORTHSTONE')!.version, latest.version, 'not used until verified');
    assert.equal(treasury.ownBankDetails(company(supplier)).versions.at(-1)!.status, 'PROPOSED');
  });
});

describe('one company statement across projects', () => {
  let first: string;
  let second: string;
  let e2eFirst: string;
  let e2eSecond: string;
  const paid = (amountMinor: number) => {
    const payable = payableFor('SUP-NORTHSTONE', String(amountMinor / 100_00));
    clear(payable);
    const prepared = batch([{ payableId: payable, amountMinor }]);
    authorised(prepared.id);
    return released(prepared.id).instructions[0]!.endToEndId;
  };
  const companyImport = (rows: string[], idempotencyKey = key(), who = seed.users.qs!.auth) =>
    treasury.importCompanyStatement(company(who), (id) => ctxOf(who, undefined, id), { payingAccountId: account, format: 'CSV', content: csv(rows) }, idempotencyKey);

  before(() => {
    first = project;
    const gov = platform.context(seed.users.admin!.auth, `${seed.tenantId}-governance`, { source: 'WEB' });
    const portfolioId = String(platform.ledger.listByTenant(seed.tenantId, 'Portfolio')[0]!.state.id);
    second = structure.createProject(gov, {
      portfolioId, name: 'Stage four depot, phase two', sectorType: 'TRANSPORT', assetType: 'Depot yard', location: { continentCode: 'EU', countryCode: 'GB', city: 'Derby' },
      contractValueMinor: 1_000_000_00, currency: 'GBP', plannedStart: '2026-06-01', plannedCompletion: '2027-12-17', startingPhase: 'CONSTRUCTION', startingPhaseReason: 'Contract awarded elsewhere; joins the lifecycle on site',
    }).projectId;
    project = second;
    cost.approveBudget(as('owner'), { version: 'B1', byCostCode: [{ costCode: '2.1', description: 'External works', budgetMinor: 500_000_00 }], contingencyMinor: 0, managementReserveMinor: 0, tenderMarginPercent: 8 });
    e2eSecond = paid(2_000_00);
    project = first;
    e2eFirst = paid(1_000_00);
  });

  it('reconciles each project’s payments from one import, and names the lines no project claims', () => {
    const rows = [`BTX-CO-1,${e2eFirst},DEBIT,1000.00,GBP,${today()},`, `BTX-CO-2,${e2eSecond},DEBIT,2000.00,GBP,${today()},`, `BTX-CO-FEE,,DEBIT,7.50,GBP,${today()},`];
    const idempotencyKey = key();
    const result = companyImport(rows, idempotencyKey);
    assert.deepEqual(result.projects.map((entry) => [entry.projectId, entry.settled, entry.duplicates, entry.replayed]).sort(), [[first, 1, 0, false], [second, 1, 0, false]].sort());
    assert.deepEqual(result.skipped, []);
    assert.deepEqual(result.unclaimed.map((line) => [line.bankTransactionId, line.amountMinor]), [['BTX-CO-FEE', 7_50]], 'the bank charge is nobody’s payment');
    assert.equal(result.unclaimedComplete, true);
    const settledOn = (projectId: string, e2e: string) => treasury.batches(ctxOf(seed.users.qs!.auth, undefined, projectId)).flatMap((entry) => entry.instructions).find((entry) => entry.endToEndId === e2e)!;
    assert.equal(settledOn(first, e2eFirst).settlement!.bankTransactionId, 'BTX-CO-1');
    assert.equal(settledOn(second, e2eSecond).settlement!.bankTransactionId, 'BTX-CO-2');
    // On each project, the other project's line is not ours rather than a duplicate.
    const onSecond = treasury.statements(ctxOf(seed.users.qs!.auth, undefined, second)).at(-1)!;
    assert.equal(onSecond.lines.find((line) => line.bankTransactionId === 'BTX-CO-1')!.outcome, 'UNRELATED');
    const again = companyImport(rows, idempotencyKey);
    assert.ok(again.projects.every((entry) => entry.replayed), 'the same key replays and posts nothing');
    assert.deepEqual(again.projects.map((entry) => entry.statementId).sort(), result.projects.map((entry) => entry.statementId).sort());
  });

  it('lets a project import the file another project already imported — the defect this replaces', () => {
    const e2eA = paid(1_500_00);
    project = second;
    const e2eB = paid(2_500_00);
    project = first;
    const rows = [`BTX-HAND-1,${e2eA},DEBIT,1500.00,GBP,${today()},`, `BTX-HAND-2,${e2eB},DEBIT,2500.00,GBP,${today()},`];
    assert.equal(statement(rows).lines.find((line) => line.bankTransactionId === 'BTX-HAND-1')!.outcome, 'SETTLED');
    refused(() => statement(rows), 'STATEMENT_ALREADY_IMPORTED');
    // Before, the second project was refused this file as already imported, and its line would have read as a duplicate.
    const onSecond = treasury.importStatement(ctxOf(seed.users.qs!.auth, undefined, second), { payingAccountId: account, format: 'CSV', content: csv(rows) }, key());
    assert.equal(onSecond.lines.find((line) => line.bankTransactionId === 'BTX-HAND-2')!.outcome, 'SETTLED');
    assert.equal(onSecond.lines.find((line) => line.bankTransactionId === 'BTX-HAND-1')!.outcome, 'UNRELATED');
  });

  it('skips a project that already has the file, stops on a bad file, and refuses an account nothing was paid from', () => {
    const e2e = paid(1_200_00);
    const rows = [`BTX-SKIP-1,${e2e},DEBIT,1200.00,GBP,${today()},`];
    statement(rows);
    const result = companyImport(rows);
    assert.deepEqual(result.skipped.map((entry) => [entry.projectId, entry.code]), [[first, 'STATEMENT_ALREADY_IMPORTED']]);
    assert.deepEqual(result.projects.map((entry) => entry.projectId), [second]);
    assert.deepEqual(result.unclaimed, [], 'claimed on the project that already had it');
    assert.equal(result.unclaimedComplete, true);
    refused(() => companyImport(['not,a,statement']), 'STATEMENT_MALFORMED');
    const spare = treasury.registerPayingAccount(company(seed.users.owner!.auth, v('TreasurySettings', `${seed.tenantId}:treasury`)), { name: 'Reserve', debtorName: 'Meridian Build Ltd', iban: 'GB33BUKB20201555555555', bic: 'BUKBGB22', currency: 'GBP' }, key()).id;
    refused(() => treasury.importCompanyStatement(company(seed.users.qs!.auth), (id) => ctxOf(seed.users.qs!.auth, undefined, id), { payingAccountId: spare, format: 'CSV', content: csv(rows) }, key()), 'STATEMENT_NO_PAYMENTS');
    refused(() => companyImport(rows, key(), seed.users.siteManager!.auth), 'ACCESS_DENIED');
  });
});

describe('a company payment run: one bank file for several projects', () => {
  let first: string;
  let other: string;
  const contextFor = (who: AuthContext) => (id: string) => ctxOf(who, undefined, id);
  const run = (id: string) => treasury.paymentRuns(company(seed.users.qs!.auth)).find((entry) => entry.id === id)!;
  const batchOn = (projectId: string, id: string) => treasury.batches(ctxOf(seed.users.qs!.auth, undefined, projectId)).find((entry) => entry.id === id)!;
  /** A batch waiting for authorisation on a project, paying `pounds` to Northstone or Calder. */
  const preparedOn = (projectId: string, pounds: number, supplier = 'SUP-NORTHSTONE', executionDate = today(), payingAccountId = account) => {
    const was = project;
    project = projectId;
    try {
      const payable = payableFor(supplier, String(pounds / 100));
      clear(payable);
      return treasury.prepareBatch(as('qs'), { payingAccountId, executionDate, allocations: [{ payableId: payable, amountMinor: pounds * 100 }] }, key());
    } finally {
      project = was;
    }
  };
  const assemble = (entries: Array<{ projectId: string; batchId: string }>, who = commercial, executionDate = today()) =>
    treasury.assemblePaymentRun(company(who), contextFor(who), { payingAccountId: account, executionDate, batches: entries, note: 'Thursday supplier run' }, key());
  const authoriseRun = (id: string, who = authoriser, snapshotHash = run(id).snapshotHash) =>
    treasury.authorisePaymentRun(company(who, v('PaymentRun', id)), contextFor(who), id, { snapshotHash, fundsConfirmed: true, fundsNote: 'Portal balance checked', note: 'Every payee and amount in the file checked' }, key());
  const releaseRun = (id: string, outcome: 'SUBMITTED' | 'UNKNOWN') =>
    treasury.releasePaymentRun(company(seed.users.qs!.auth, v('PaymentRun', id)), contextFor(seed.users.qs!.auth), id, { outcome, evidenceHash: evidence(`run portal ${id} ${outcome}`), note: outcome === 'SUBMITTED' ? 'Uploaded and approved on the bank portal' : 'Portal timed out on upload' }, key());
  /** What every project has committed from the account to payments not yet settled or failed. */
  const committedEverywhere = () =>
    platform.ledger
      .listByTenant(seed.tenantId, 'PaymentBatch')
      .map((record) => record.state as unknown as treasury.PaymentBatch)
      .filter((entry) => entry.payingAccountId === account && (entry.status === 'AUTHORISED' || entry.status === 'RELEASED'))
      .flatMap((entry) => entry.instructions)
      .filter((entry) => ['AUTHORISED', 'SUBMITTED', 'BANK_ACCEPTED', 'UNKNOWN'].includes(entry.state))
      .reduce((sum, entry) => sum + entry.amountMinor, 0);
  /** A statement whose closing balance is `amountMinor`; its one line, an incoming credit, is nobody's payment and keeps each file distinct. */
  let balances = 0;
  const balance = (amountMinor: number) => statement([`BTX-BAL-${++balances},,CREDIT,0.01,GBP,${today()},`], 'qs', { amountMinor, date: today() });

  before(() => {
    first = project;
    const gov = platform.context(seed.users.admin!.auth, `${seed.tenantId}-governance`, { source: 'WEB' });
    const portfolioId = String(platform.ledger.listByTenant(seed.tenantId, 'Portfolio')[0]!.state.id);
    other = structure.createProject(gov, {
      portfolioId, name: 'Stage four depot, phase three', sectorType: 'TRANSPORT', assetType: 'Depot yard', location: { continentCode: 'EU', countryCode: 'GB', city: 'Derby' },
      contractValueMinor: 1_000_000_00, currency: 'GBP', plannedStart: '2026-06-01', plannedCompletion: '2027-12-17', startingPhase: 'CONSTRUCTION', startingPhaseReason: 'Contract awarded elsewhere; joins the lifecycle on site',
    }).projectId;
    project = other;
    cost.approveBudget(as('owner'), { version: 'B1', byCostCode: [{ costCode: '2.1', description: 'External works', budgetMinor: 500_000_00 }], contingencyMinor: 0, managementReserveMinor: 0, tenderMarginPercent: 8 });
    project = first;
  });

  it('combines batches from one account on one date, and refuses anything that would not be one file', () => {
    const a = preparedOn(first, 600);
    const b = preparedOn(other, 700, 'SUP-CALDER');
    refused(() => assemble([{ projectId: first, batchId: a.id }]), 'RUN_SIZE');
    refused(() => assemble([{ projectId: first, batchId: a.id }, { projectId: first, batchId: a.id }]), 'RUN_BATCH_TWICE');
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    const later = preparedOn(other, 100, 'SUP-NORTHSTONE', tomorrow);
    refused(() => assemble([{ projectId: first, batchId: a.id }, { projectId: other, batchId: later.id }]), 'RUN_MISMATCH');
    const reserve = treasury.payingAccounts(company(seed.users.qs!.auth)).find((entry) => entry.name === 'Reserve')!.id;
    const elsewhere = preparedOn(other, 100, 'SUP-NORTHSTONE', today(), reserve);
    refused(() => assemble([{ projectId: first, batchId: a.id }, { projectId: other, batchId: elsewhere.id }]), 'RUN_MISMATCH');
    const gone = preparedOn(other, 100);
    project = other;
    authorised(gone.id);
    project = first;
    refused(() => assemble([{ projectId: first, batchId: a.id }, { projectId: other, batchId: gone.id }]), 'BATCH_STATE');
    refused(() => assemble([{ projectId: first, batchId: a.id }, { projectId: other, batchId: b.id }], seed.users.siteManager!.auth), 'ACCESS_DENIED');

    const assembled = assemble([{ projectId: first, batchId: a.id }, { projectId: other, batchId: b.id }]);
    assert.match(assembled.reference, /^RUN-\d{6}$/);
    assert.deepEqual([assembled.status, assembled.count, assembled.controlSumMinor], ['ASSEMBLED', 2, 1_300_00]);
    assert.deepEqual(assembled.batches.map((entry) => [entry.reference, entry.projectName]), [[a.reference, 'Stage four yard'], [b.reference, 'Stage four depot, phase three']]);
    assert.equal(batchOn(first, a.id).status, 'PREPARED', 'nothing about a batch changes until the run is authorised');
    // Held for the run: not authorised, cancelled or put in another run on its own.
    refused(() => authorised(a.id), 'BATCH_IN_RUN');
    refused(() => treasury.cancelBatch(as('qs', v('PaymentBatch', a.id)), a.id, { reason: 'Changed my mind' }, key()), 'BATCH_IN_RUN');
    refused(() => assemble([{ projectId: first, batchId: a.id }, { projectId: other, batchId: later.id }], commercial, tomorrow), 'RUN_MISMATCH');
    const c = preparedOn(first, 50);
    refused(() => assemble([{ projectId: first, batchId: c.id }, { projectId: other, batchId: b.id }]), 'BATCH_IN_RUN');
    assert.deepEqual(treasury.treasuryRegister(as('qs')).batches.find((entry) => entry.id === a.id)!.inRun, { id: assembled.id, reference: assembled.reference });
    const register = treasury.paymentRunRegister(company(seed.users.qs!.auth), contextFor(seed.users.qs!.auth));
    assert.ok(register.runs.some((entry) => entry.id === assembled.id));
    assert.ok(register.candidates.some((entry) => entry.batchId === c.id) && !register.candidates.some((entry) => entry.batchId === a.id), 'a batch in a run is not offered for another');
  });

  it('is authorised as one decision: by nobody who made it, with a second factor, within a limit covering the whole run', () => {
    const assembled = treasury.paymentRuns(company(seed.users.qs!.auth)).find((entry) => entry.status === 'ASSEMBLED')!;
    balance(committedEverywhere() + 10_000_00);
    refused(() => authoriseRun(assembled.id, commercial), 'TREASURY_SAME_PERSON');
    refused(() => authoriseRun(assembled.id, withoutMfa(authoriser)), 'STRONG_AUTH_REQUIRED');
    refused(() => authoriseRun(assembled.id, authoriser, 'sha256:not-what-it-is'), 'RUN_SNAPSHOT_STALE');
    // £600 and £700 are each within Priya's £1,000 limit; the run's £1,300 is not, and the run is what is signed off.
    refused(() => authoriseRun(assembled.id, finance), 'AUTHORITY_LIMIT_EXCEEDED');
    refused(() => treasury.authorisePaymentRun(company(authoriser), contextFor(authoriser), assembled.id, { snapshotHash: assembled.snapshotHash, note: 'Checked' }, key()), 'PRECONDITION_REQUIRED');

    const done = authoriseRun(assembled.id);
    assert.equal(done.status, 'AUTHORISED');
    assert.equal(done.authorisation!.funds.basis, 'STATEMENT');
    assert.equal(done.authorisation!.authority.comparedMinor, 1_300_00, 'the limit is compared with the run’s total');
    for (const entry of done.batches) {
      const batch = batchOn(entry.projectId, entry.batchId);
      assert.equal(batch.status, 'AUTHORISED');
      assert.deepEqual(batch.authorisation!.run, { id: done.id, reference: done.reference });
      assert.equal(batch.authorisation!.fileHash, done.authorisation!.fileHash, 'each batch is carried by the run’s file');
      assert.ok(batch.instructions.every((instruction) => instruction.state === 'AUTHORISED'));
    }
    refused(() => authoriseRun(assembled.id), 'RUN_STATE');
  });

  it('writes one pain.001 with a block per batch under the batch’s reference, identical on every download', () => {
    const authorisedRun = treasury.paymentRuns(company(seed.users.qs!.auth)).find((entry) => entry.status === 'AUTHORISED')!;
    const file = treasury.paymentRunFile(company(seed.users.qs!.auth), contextFor(seed.users.qs!.auth), authorisedRun.id);
    const xml = file.bytes.toString('utf8');
    assert.equal(file.filename, `${authorisedRun.reference}.pain.001.xml`);
    assert.match(xml, new RegExp(`<GrpHdr><MsgId>${authorisedRun.reference}</MsgId>.*<NbOfTxs>2</NbOfTxs><CtrlSum>1300.00</CtrlSum>`));
    const blocks = [...xml.matchAll(/<PmtInf><PmtInfId>([^<]+)<\/PmtInfId>.*?<NbOfTxs>(\d+)<\/NbOfTxs><CtrlSum>([^<]+)<\/CtrlSum>/g)].map((match) => match.slice(1));
    assert.deepEqual(blocks, authorisedRun.batches.map((entry) => [entry.reference, String(entry.count), (entry.controlSumMinor / 100).toFixed(2)]));
    assert.equal(treasury.paymentRunFile(company(seed.users.qs!.auth), contextFor(seed.users.qs!.auth), authorisedRun.id).bytes.toString('utf8'), xml);
    const [one] = authorisedRun.batches;
    refused(() => treasury.bankFile(ctxOf(seed.users.qs!.auth, undefined, one!.projectId), one!.batchId), 'BATCH_IN_RUN');
    assert.ok(platform.ledger.listByTenant(seed.tenantId, 'BankFileDownload').some((record) => record.state.runId === authorisedRun.id));
    refused(() => treasury.paymentRunFile(company(seed.users.siteManager!.auth), contextFor(seed.users.siteManager!.auth), authorisedRun.id), 'ACCESS_DENIED');
  });

  it('is uploaded once: a timed-out upload holds every payment, a confirmed one moves every batch', () => {
    const authorisedRun = treasury.paymentRuns(company(seed.users.qs!.auth)).find((entry) => entry.status === 'AUTHORISED')!;
    const [one] = authorisedRun.batches;
    refused(() => treasury.releaseBatch(ctxOf(seed.users.qs!.auth, v('PaymentBatch', one!.batchId), one!.projectId), one!.batchId, { outcome: 'SUBMITTED', evidenceHash: evidence('alone'), note: 'On its own' }, key()), 'BATCH_IN_RUN');
    releaseRun(authorisedRun.id, 'UNKNOWN');
    assert.ok(authorisedRun.batches.every((entry) => batchOn(entry.projectId, entry.batchId).instructions.every((instruction) => instruction.state === 'UNKNOWN')));
    const released = releaseRun(authorisedRun.id, 'SUBMITTED');
    assert.deepEqual(released.releases.map((entry) => [entry.outcome, entry.payments]), [['UNKNOWN', 2], ['SUBMITTED', 2]]);
    for (const entry of authorisedRun.batches) {
      const batch = batchOn(entry.projectId, entry.batchId);
      assert.equal(batch.status, 'RELEASED');
      assert.ok(batch.instructions.every((instruction) => instruction.state === 'SUBMITTED'));
      assert.equal(batch.releases.at(-1)!.runId, authorisedRun.id);
      assert.ok(findByHashInProject(platform.ledger, entry.projectId, batch.releases.at(-1)!.evidenceHash), 'the portal confirmation is evidence on each project');
    }
    refused(() => treasury.cancelPaymentRun(company(seed.users.qs!.auth, v('PaymentRun', authorisedRun.id)), contextFor(seed.users.qs!.auth), authorisedRun.id, { reason: 'Too late now' }, key()), 'RUN_STATE');
  });

  it('takes the bank’s report on the run to each batch: by payment, by block, and a stranger reported and left alone', () => {
    const sent = treasury.paymentRuns(company(seed.users.qs!.auth)).find((entry) => entry.status === 'RELEASED')!;
    const [one, two] = sent.batches.map((entry) => batchOn(entry.projectId, entry.batchId));
    const content =
      `<?xml version="1.0" encoding="UTF-8"?><Document xmlns="urn:iso:std:iso:20022:tech:xsd:pain.002.001.10"><CstmrPmtStsRpt>` +
      `<GrpHdr><MsgId>PSR-RUN-1</MsgId><CreDtTm>2026-12-08T09:00:00</CreDtTm></GrpHdr>` +
      `<OrgnlGrpInfAndSts><OrgnlMsgId>${sent.reference}</OrgnlMsgId><OrgnlMsgNmId>pain.001.001.09</OrgnlMsgNmId><GrpSts>PART</GrpSts></OrgnlGrpInfAndSts>` +
      `<OrgnlPmtInfAndSts><OrgnlPmtInfId>${one!.reference}</OrgnlPmtInfId><TxInfAndSts><StsId>R-1</StsId><OrgnlEndToEndId>${one!.instructions[0]!.endToEndId}</OrgnlEndToEndId><TxSts>ACSC</TxSts></TxInfAndSts>` +
      `<TxInfAndSts><StsId>R-X</StsId><OrgnlEndToEndId>PAY-999999-001</OrgnlEndToEndId><TxSts>ACCP</TxSts></TxInfAndSts></OrgnlPmtInfAndSts>` +
      `<OrgnlPmtInfAndSts><OrgnlPmtInfId>${two!.reference}</OrgnlPmtInfId><PmtInfSts>RJCT</PmtInfSts><StsRsnInf><Rsn><Cd>AM04</Cd></Rsn><AddtlInf>Insufficient funds</AddtlInf></StsRsnInf></OrgnlPmtInfAndSts>` +
      `</CstmrPmtStsRpt></Document>`;
    refused(() => treasury.importStatusReport(ctxOf(seed.users.qs!.auth, undefined, one!.projectId), { content }, key()), 'STATUS_REPORT_FOR_RUN');
    const imported = treasury.importRunStatusReport(company(seed.users.qs!.auth), contextFor(seed.users.qs!.auth), { content }, key());
    assert.deepEqual(imported.batches.map((entry) => [entry.reference, entry.outcomes.map((outcome) => `${outcome.code}:${outcome.outcome}`)]), [[one!.reference, ['ACSC:APPLIED']], [two!.reference, ['RJCT:APPLIED']]]);
    assert.equal(imported.batches[1]!.outcomes[0]!.reason, 'AM04: Insufficient funds');
    assert.deepEqual(imported.notInFile.map((entry) => entry.endToEndId), ['PAY-999999-001']);
    assert.equal(batchOn(one!.projectId, one!.id).instructions[0]!.state, 'BANK_ACCEPTED', 'accepted, not settled: settlement comes only from a statement');
    assert.equal(batchOn(two!.projectId, two!.id).instructions[0]!.state, 'REJECTED');
    const again = treasury.importRunStatusReport(company(seed.users.qs!.auth), contextFor(seed.users.qs!.auth), { content }, key());
    assert.deepEqual(again.batches.flatMap((entry) => entry.outcomes.map((outcome) => outcome.outcome)), ['DUPLICATE', 'DUPLICATE'], 'a re-sent report changes nothing');
    assert.deepEqual(run(sent.id).statusReports, ['PSR-RUN-1']);
    refused(() => treasury.importRunStatusReport(company(seed.users.qs!.auth), contextFor(seed.users.qs!.auth), { content: content.replace(sent.reference, 'RUN-999999') }, key()), 'STATUS_REPORT_UNMATCHED');
  });

  it('cancelled before release, puts each batch back to waiting for authorisation exactly as it was prepared', () => {
    const c = preparedOn(first, 120);
    const d = preparedOn(other, 130);
    const assembled = assemble([{ projectId: first, batchId: c.id }, { projectId: other, batchId: d.id }]);
    balance(committedEverywhere() + 10_000_00);
    authoriseRun(assembled.id);
    const cancelled = treasury.cancelPaymentRun(company(seed.users.qs!.auth, v('PaymentRun', assembled.id)), contextFor(seed.users.qs!.auth), assembled.id, { reason: 'Northstone asked to be paid next week' }, key());
    assert.deepEqual([cancelled.status, cancelled.cancellation!.withdrawn.sort()], ['CANCELLED', [c.id, d.id].sort()]);
    const back = batchOn(first, c.id);
    assert.equal(back.status, 'PREPARED');
    assert.equal(back.authorisation, undefined);
    assert.equal(back.snapshotHash, c.snapshotHash, 'the batch as it was prepared');
    assert.ok(back.instructions.every((instruction) => instruction.state === 'RESERVED'), 'still holding its balances');
    assert.equal(batchOn(first, c.id).instructions[0]!.history.at(-1)!.source, 'RUN_CANCELLED');
    // And it is a batch again: authorised on its own.
    assert.equal(authorised(c.id).status, 'AUTHORISED');
  });

  it('checks the funds against what every project has committed from the account', () => {
    // The defect this replaced: a batch's funds check counted only its own project's commitments.
    const here = preparedOn(first, 400);
    const there = preparedOn(other, 500);
    balance(committedEverywhere() + 600_00);
    project = other;
    authorised(there.id);
    project = first;
    refused(() => authorised(here.id), 'FUNDS_INSUFFICIENT');
    const runOf = assemble([{ projectId: first, batchId: here.id }, { projectId: first, batchId: preparedOn(first, 50).id }]);
    refused(() => authoriseRun(runOf.id), 'FUNDS_INSUFFICIENT');
    balance(committedEverywhere() + 450_00);
    assert.equal(authoriseRun(runOf.id).status, 'AUTHORISED', 'the run’s total, £450, fits what is left');
  });
});
