import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import * as allocations from '../src/domain/commercialrisk/allocations.ts';
import * as liquidity from '../src/domain/commercialrisk/liquidity.ts';
import { Platform, type PlatformUser } from '../src/platform.ts';
import { authOf, seedDemoProject, type SeedResult } from '../src/seed.ts';
import { bareConstructionProject, throwsCode } from './helpers.ts';

/**
 * Allocations (the uploaded specification v2, §21, S01 and S05): a bank
 * movement joined to the exact movement it pays, by source and payer, never
 * past what is left of either; a replay is one allocation; a promise sits
 * beside a receivable and never clears it.
 */

let platform: Platform;
let seed: SeedResult;
let finance: PlatformUser;
let director: PlatformUser;
let projectId: string;

const k = (pounds: number) => Math.round(pounds * 100_000);
const gov = (user: PlatformUser) => platform.context(authOf(platform, user.id), `${seed.tenantId}-governance`, { source: 'WEB' });

before(async () => {
  platform = new Platform();
  seed = await seedDemoProject(platform);
  finance = platform.createUser({ tenantId: seed.tenantId, name: 'Finance Lead', email: 'fl@alloc.example', roles: ['COMMERCIAL_MANAGER'] });
  director = platform.users(seed.tenantId).find((user) => user.id === seed.users.owner!.id)!;
  ({ projectId } = await bareConstructionProject(platform, seed, 'Allocation fixture'));
});

describe('S05: a deposit and the invoice it is part of', () => {
  before(() => {
    liquidity.recordCashEvent(gov(finance), { sourceId: 'po-778-materials', projectId, date: '2027-05-15', amountMinor: -k(96), category: 'SUPPLIER', status: 'EXPECTED', evidence: 'PO-778, invoice INV-5521', counterparty: 'Northern Steel Ltd' });
    liquidity.recordCashEvent(gov(finance), { sourceId: 'po-779-other', projectId, date: '2027-05-20', amountMinor: -k(30), category: 'SUPPLIER', status: 'EXPECTED', evidence: 'PO-779', counterparty: 'Northern Steel Ltd' });
  });

  it('leaves £48,000 payable after a £48,000 deposit, and the deposit cannot pay another invoice', () => {
    allocations.recordBankMovement(gov(finance), { bankRef: 'BACS-20270401-01', date: '2027-04-01', amountMinor: -k(48), counterparty: 'Northern Steel Ltd', evidence: 'Bank statement line' });
    allocations.allocate(gov(finance), { bankRef: 'BACS-20270401-01', sourceId: 'po-778-materials', amountMinor: k(48) });
    const open = liquidity.cashEvents(gov(finance)).filter((event) => event.sourceId.startsWith('po-778-materials') && event.status === 'EXPECTED');
    assert.deepEqual(open.map((event) => event.amountMinor), [-k(48)], 'only £48k remains payable');
    throwsCode(() => allocations.allocate(gov(finance), { bankRef: 'BACS-20270401-01', sourceId: 'po-779-other', amountMinor: k(10) }), 'OVER_ALLOCATED');
    allocations.recordBankMovement(gov(finance), { bankRef: 'BACS-20270510-02', date: '2027-05-10', amountMinor: -k(60), counterparty: 'Northern Steel Ltd', evidence: 'Bank statement line' });
    throwsCode(() => allocations.allocate(gov(finance), { bankRef: 'BACS-20270510-02', sourceId: 'po-778-materials', amountMinor: k(60) }), 'OVER_ALLOCATED', 'not past the invoice value');
  });

  it('refuses a payer that is not the one the obligation names, and a receipt against a payment', () => {
    allocations.recordBankMovement(gov(finance), { bankRef: 'BACS-OTHER', date: '2027-05-10', amountMinor: -k(10), counterparty: 'Someone Else Ltd', evidence: 'Bank statement line' });
    throwsCode(() => allocations.allocate(gov(finance), { bankRef: 'BACS-OTHER', sourceId: 'po-779-other', amountMinor: k(10) }), 'PAYER_MISMATCH');
    allocations.recordBankMovement(gov(finance), { bankRef: 'REC-1', date: '2027-05-10', amountMinor: k(10), counterparty: 'Northern Steel Ltd', evidence: 'Refund' });
    throwsCode(() => allocations.allocate(gov(finance), { bankRef: 'REC-1', sourceId: 'po-779-other', amountMinor: k(10) }), 'DIRECTION_MISMATCH');
  });
});

describe('S01: the late certificate, a promise and the bank message', () => {
  before(() => {
    liquidity.recordCashEvent(gov(finance), { sourceId: 'cert-4', projectId, date: '2026-12-01', amountMinor: k(180), category: 'SALES', status: 'EXPECTED', evidence: 'Payment certificate 4', counterparty: 'Riverside Homes Ltd' });
  });

  it('keeps promised, certified and settled apart; a promise never clears overdue', () => {
    allocations.recordPromise(gov(finance), { sourceId: 'cert-4', amountMinor: k(60), promisedFor: '2027-12-03', evidence: 'Client email of 1 December' });
    const before = allocations.receivables(gov(finance), '2026-12-10').find((entry) => entry.rootSourceId === 'cert-4')!;
    assert.equal(before.certifiedMinor, k(180));
    assert.equal(before.promisedMinor, k(60));
    assert.equal(before.settledMinor, 0);
    assert.equal(before.overdue, true, 'a promise does not clear overdue');
  });

  it('allocates a £60,000 receipt once, however often the bank message is replayed', () => {
    const movement = { bankRef: 'FPS-20261210-7', date: '2026-12-10', amountMinor: k(60), counterparty: 'Riverside Homes Ltd', evidence: 'Bank statement line' };
    allocations.recordBankMovement(gov(finance), movement);
    allocations.recordBankMovement(gov(finance), movement);
    throwsCode(() => allocations.recordBankMovement(gov(finance), { ...movement, amountMinor: k(61) }), 'BANK_REFERENCE_REUSED');
    const first = allocations.allocate(gov(finance), { bankRef: 'FPS-20261210-7', sourceId: 'cert-4', amountMinor: k(60) });
    const again = allocations.allocate(gov(finance), { bankRef: 'FPS-20261210-7', sourceId: 'cert-4', amountMinor: k(60) });
    assert.equal(again.id, first.id, 'one allocation');
    const position = allocations.receivables(gov(finance), '2026-12-10').find((entry) => entry.rootSourceId === 'cert-4')!;
    assert.equal(position.settledMinor, k(60));
    assert.equal(position.outstandingMinor, k(120));
    assert.equal(position.certifiedMinor, k(180));
    assert.equal(allocations.bankMovements(gov(finance)).find((entry) => entry.bankRef === 'FPS-20261210-7')!.unallocatedMinor, 0);
    // The settlement itself, replayed, is the same settlement.
    const replay = liquidity.settleCashEvent(gov(finance), 'cert-4', { amountMinor: k(60), date: '2026-12-10', settlementRef: 'FPS-20261210-7' });
    assert.equal(replay.settled.amountMinor, k(60));
  });

  it('reverses an allocation by a record of its own, keeping the original, and expects the money again on a stated date', () => {
    const allocation = allocations.receivables(gov(finance), '2026-12-10').find((entry) => entry.rootSourceId === 'cert-4')!.allocations[0]!;
    const qs = platform.users(seed.tenantId).find((user) => user.id === seed.users.qs!.id)!;
    throwsCode(() => allocations.reverseAllocation(gov(qs), allocation.id, { reason: 'Bank recalled the payment as sent in error.', expectedOn: '2027-01-15' }), 'ACCESS_DENIED');
    const reversal = allocations.reverseAllocation(gov(director), allocation.id, { reason: 'Bank recalled the payment as sent in error.', expectedOn: '2027-01-15' });
    assert.equal(reversal.reversal?.of, allocation.id);
    const position = allocations.receivables(gov(finance), '2026-12-10').find((entry) => entry.rootSourceId === 'cert-4')!;
    assert.equal(position.outstandingMinor, k(180));
    assert.equal(position.allocations.length, 2, 'the original and its reversal both kept');
    throwsCode(() => allocations.reverseAllocation(gov(director), allocation.id, { reason: 'Reversing it a second time over.', expectedOn: '2027-01-15' }), 'ALREADY_REVERSED');
  });
});
