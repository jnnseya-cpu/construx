/**
 * Group consolidation (§11.3), done at group level by group finance.
 *
 * It reads only what each company released to the group: the trial balance at
 * the period end, frozen by hash, with the fingerprint of the journals behind
 * it. A company that has not released is missing from the perimeter and the
 * consolidation does not proceed. Nothing is written back to any company's
 * books: eliminations exist only here.
 *
 * Every company keeps the same chart, so accounts map by code. Eliminations
 * come from the intercompany pairs between members: the receivable against
 * the payable at the period end, and a recharge's revenue against the cost it
 * is to the other company in the year. A recharge the other company
 * capitalised is not eliminated automatically — the unrealised profit in the
 * asset needs assessing — and blocks approval until it is resolved, as does a
 * pair only one side has posted or whose two sides disagree.
 *
 * A subsidiary whose acquisition (or formation by the parent) group finance
 * recorded and another member approved is consolidated by acquisition
 * accounting (`acquisitions.ts`, FRS 102 sections 9 and 19): the parent's
 * investment eliminated against the pre-acquisition equity, goodwill or
 * negative goodwill and its amortisation or release, fair-value adjustments
 * and their release, the non-controlling interest in equity and in the year's
 * profit, changes in the holding through equity, and dividends paid within
 * the group. Results before the acquisition date are eliminated, so the group
 * carries the subsidiary's results only from that date.
 *
 * What is not supported makes the result a management aggregation rather than
 * a statutory consolidation, and it says why: ownership below 100% or
 * investments held without an approved acquisition record, a member whose
 * period is not hard-closed, members with different financial years. Books
 * are kept in GBP only, so no translation arises.
 *
 * Approval is by a second person with group finance, against the hash of the
 * perimeter, the releases and the eliminations. A release revised, or a
 * journal posted on or before the period end in any member's books, makes the
 * approved consolidation out of date.
 */
import { DomainError, NotFoundError } from '../../core/errors.ts';
import { ulid } from '../../core/ids.ts';
import type { AuthContext } from '../../identity/auth.ts';
import type { Platform } from '../../platform.ts';
import { invalid, isoDate, text } from '../commercialrisk/common.ts';
import { acquisitionFor, groupReleaseOf, GROUP_ROWS, holdingAt, rowNet, subsidiaryEliminations, type Acquisition, type SubsidiaryResult } from './acquisitions.ts';
import { DIRECT_COST_GROUP, STARTER_CHART, type AccountType } from './chart.ts';
import { gbp, hashOf, nowIso } from './common.ts';
import { fingerprintThrough, foreignJournals, IC_PAIR, pairBalance, type GroupRelease, type IcSide } from './intercompany.ts';

export const CONSOLIDATION = 'FinanceConsolidation';

export type Member = { tenantId: string; name: string; ownershipPercent: number; controlBasis: string };
type Row = { code: string; name: string; type: AccountType; reportGroup: string; entities: Record<string, number>; eliminationMinor: number; groupMinor: number };
type Elimination = { pairId: string; kind: string; description: string; basis?: string; lines: Array<{ code: string; debitMinor: number; creditMinor: number }> };
type AppliedAcquisition = { id: string; hash: string; changes: string[] };
type Exception = { code: string; detail: string; blocking: boolean };

export type Consolidation = {
  id: string;
  groupId: string;
  periodEnd: string;
  revision: number;
  members: Member[];
  releases: Array<{ tenantId: string; releaseId: string; revision: number; trialBalanceHash: string; fingerprint: string; periodStatus: string; yearStart: string }>;
  rows: Row[];
  eliminations: Elimination[];
  exceptions: Exception[];
  bridge: { turnover: { entitiesMinor: number; eliminatedMinor: number; groupMinor: number }; costOfSales: { entitiesMinor: number; eliminatedMinor: number; groupMinor: number }; grossProfit: { entitiesMinor: number; groupMinor: number } };
  /** Absent on consolidations prepared before acquisition accounting existed. */
  acquisitions?: AppliedAcquisition[];
  subsidiaries?: SubsidiaryResult[];
  attribution?: Attribution;
  basis: 'STATUTORY_CANDIDATE' | 'MANAGEMENT_AGGREGATION';
  basisReasons: string[];
  balanced: boolean;
  hash: string;
  status: 'PREPARED' | 'APPROVED';
  preparedBy: string;
  preparedAt: string;
  approvedBy?: string;
  approvedAt?: string;
  approvalNote?: string;
};

export type Attribution = {
  profitForYearMinor: number;
  ownersOfParentMinor: number;
  nonControllingMinor: number;
  equityMinor: number;
  equityOwnersMinor: number;
  equityNonControllingMinor: number;
  goodwillNetMinor: number;
  negativeGoodwillNetMinor: number;
};

const governance = (groupId: string) => `${groupId}-governance`;
const idOf = (periodEnd: string) => `CON-${periodEnd}`;
const releaseOf = groupReleaseOf;

/** The acquisitions that apply at a period end: approved, and dated on or before it. */
function appliedAt(acquisition: Acquisition | undefined, periodEnd: string): Acquisition | undefined {
  return acquisition !== undefined && acquisition.status === 'APPROVED' && acquisition.acquisitionDate <= periodEnd ? acquisition : undefined;
}
const appliedRef = (acquisition: Acquisition, periodEnd: string): AppliedAcquisition => ({ id: acquisition.id, hash: acquisition.hash, changes: acquisition.changes.filter((change) => change.status === 'APPROVED' && change.date <= periodEnd).map((change) => change.hash) });

/** Each release still stands on the books as they are now. */
function staleReleases(platform: Platform, releases: Consolidation['releases'], periodEnd: string): string[] {
  return releases.filter((entry) => fingerprintThrough(foreignJournals(platform.ledger, entry.tenantId), periodEnd) !== entry.fingerprint).map((entry) => entry.tenantId);
}

function parseMembers(raw: unknown, companies: Array<{ tenantId: string; name: string }>): Member[] {
  if (!Array.isArray(raw) || raw.length < 2) invalid('members', 'At least two companies of the group');
  if (raw.length > companies.length) invalid('members', 'Only companies of the group');
  const seen = new Set<string>();
  return raw.map((entry, index) => {
    const value = (entry ?? {}) as Record<string, unknown>;
    const at = `members[${index}]`;
    const company = companies.find((candidate) => candidate.tenantId === value.tenantId);
    if (!company) invalid(`${at}.tenantId`, 'A company of this group');
    if (seen.has(company.tenantId)) invalid(`${at}.tenantId`, 'Listed twice');
    seen.add(company.tenantId);
    const percent = value.ownershipPercent;
    if (typeof percent !== 'number' || !Number.isFinite(percent) || percent <= 0 || percent > 100) invalid(`${at}.ownershipPercent`, 'Between 0 and 100');
    return { tenantId: company.tenantId, name: company.name, ownershipPercent: percent, controlBasis: text(value.controlBasis, `${at}.controlBasis`, 5, 500) };
  });
}

/** The consolidation the releases and pairs give now, before anybody prepares it. */
export function consolidationWorkpaper(platform: Platform, group: { groupId: string; companies: Array<{ tenantId: string; name: string }> }, input: { periodEnd: string; members: unknown }) {
  const periodEnd = isoDate(input.periodEnd, 'periodEnd');
  const members = parseMembers(input.members, group.companies);
  const exceptions: Exception[] = [];
  const basisReasons: string[] = [];
  const releases: Consolidation['releases'] = [];
  const found = new Map<string, GroupRelease>();
  for (const member of members) {
    const release = releaseOf(platform, group.groupId, member.tenantId, periodEnd);
    if (!release) {
      exceptions.push({ code: 'RELEASE_MISSING', detail: `${member.name} has not released its figures at ${periodEnd} to the group.`, blocking: true });
      continue;
    }
    found.set(member.tenantId, release);
    releases.push({ tenantId: member.tenantId, releaseId: release.id, revision: release.revision, trialBalanceHash: release.trialBalanceHash, fingerprint: release.fingerprint, periodStatus: release.periodStatus, yearStart: release.yearStart });
    if (release.periodStatus !== 'HARD_CLOSED') basisReasons.push(`${member.name}: the period ending ${periodEnd} is ${release.periodStatus.toLowerCase().replace('_', ' ')}, not hard-closed.`);
    const acquisition = acquisitionFor(platform, group.groupId, member.tenantId);
    const applies = appliedAt(acquisition, periodEnd);
    if (applies) {
      const held = holdingAt(applies, periodEnd);
      if (member.ownershipPercent !== held) exceptions.push({ code: 'OWNERSHIP_DIFFERS', detail: `${member.name} is entered as ${member.ownershipPercent}% owned; its recorded holding at ${periodEnd} is ${held}%.`, blocking: true });
    } else {
      if (acquisition?.status === 'APPROVED') exceptions.push({ code: 'NOT_YET_ACQUIRED', detail: `${member.name} became a subsidiary on ${acquisition.acquisitionDate}, after ${periodEnd}: it is not consolidated before then.`, blocking: true });
      if (acquisition?.status === 'PROPOSED') basisReasons.push(`${member.name}: its acquisition is recorded but not yet approved.`);
      if (member.ownershipPercent < 100) basisReasons.push(`${member.name} is ${member.ownershipPercent}% owned: the non-controlling interest needs its acquisition — holding, fair values, goodwill — recorded and approved.`);
    }
  }
  for (const stale of staleReleases(platform, releases, periodEnd)) {
    exceptions.push({ code: 'RELEASE_STALE', detail: `${members.find((member) => member.tenantId === stale)!.name}'s books changed on or before ${periodEnd} after it released them. It releases again.`, blocking: true });
  }
  if (new Set(releases.map((entry) => entry.yearStart)).size > 1) basisReasons.push('Members have different financial years: aligning adjustments are not built.');

  // Rows: every account any member carries, by code.
  const rows = new Map<string, Row>();
  for (const [tenantId, release] of found) {
    for (const row of release.rows) {
      const entry = rows.get(row.code) ?? { code: row.code, name: row.name, type: row.type, reportGroup: row.reportGroup, entities: {}, eliminationMinor: 0, groupMinor: 0 };
      entry.entities[tenantId] = (entry.entities[tenantId] ?? 0) + row.netMinor;
      rows.set(row.code, entry);
    }
  }

  // Eliminations, pair by pair, between members only.
  const eliminations: Elimination[] = [];
  const memberIds = new Set(members.map((member) => member.tenantId));
  const journals = new Map([...memberIds].map((tenantId) => [tenantId, foreignJournals(platform.ledger, tenantId)]));
  const sideOf = (tenantId: string, pairId: string) => {
    const record = platform.ledger.get({ refType: IC_PAIR, refId: `${tenantId}/${pairId}` });
    return record && record.tenantId === tenantId ? (record.state as unknown as IcSide) : undefined;
  };
  for (const tenantId of memberIds) {
    for (const record of platform.ledger.listByTenant(tenantId, IC_PAIR)) {
      const origin = record.state as unknown as IcSide;
      if (origin.side !== 'ORIGINATOR' || origin.groupId !== group.groupId || !memberIds.has(origin.counterpartyTenantId) || origin.accountingDate > periodEnd) continue;
      if (origin.status === 'WITHDRAWN') continue;
      const counter = sideOf(origin.counterpartyTenantId, origin.id);
      const label = `${origin.id} ${origin.originatorName} → ${origin.counterpartyName}: ${origin.purpose}`;
      if (!counter || counter.status !== 'POSTED') {
        exceptions.push({ code: 'IC_UNMATCHED', detail: `${label} — ${!counter ? 'not yet taken into the counterparty’s books' : 'disputed by the counterparty'}.`, blocking: true });
        continue;
      }
      const receivable = pairBalance(journals.get(origin.originatorTenantId)!, origin.id, '1170', periodEnd);
      const payable = 0 - pairBalance(journals.get(origin.counterpartyTenantId)!, origin.id, '2260', periodEnd);
      if (receivable !== payable) {
        exceptions.push({ code: 'IC_DIFFERENCE', detail: `${label} — receivable ${receivable}, payable ${payable} at ${periodEnd}.`, blocking: true });
      } else if (receivable !== 0) {
        eliminations.push({ pairId: origin.id, kind: 'BALANCE', description: `Intercompany balance ${label}`, lines: [{ code: '2260', debitMinor: receivable, creditMinor: 0 }, { code: '1170', debitMinor: 0, creditMinor: receivable }] });
      }
      const yearStart = found.get(origin.originatorTenantId)?.yearStart ?? periodEnd;
      if (origin.kind !== 'RECHARGE' || origin.accountingDate < yearStart) continue;
      const joined = [origin.originatorTenantId, origin.counterpartyTenantId]
        .map((tenantId) => appliedAt(acquisitionFor(platform, group.groupId, tenantId), periodEnd))
        .find((acquisition) => acquisition && origin.accountingDate <= acquisition.acquisitionDate);
      if (joined) {
        exceptions.push({ code: 'IC_BEFORE_ACQUISITION', detail: `${label} — dated on or before ${joined.subsidiaryName} became a subsidiary (${joined.acquisitionDate}): its results then are pre-acquisition and already eliminated, so the trading is not eliminated twice. Withdraw the pair or correct its date.`, blocking: true });
        continue;
      }
      const costRow = rows.get(counter.account);
      if (!costRow || costRow.type !== 'EXPENSE') {
        exceptions.push({ code: 'IC_CAPITALISED', detail: `${label} — ${origin.counterpartyName} holds it as ${counter.account} ${costRow?.name ?? ''}: the unrealised profit in the asset needs assessing before it is eliminated.`.trim(), blocking: true });
        continue;
      }
      eliminations.push({ pairId: origin.id, kind: 'REVENUE_COST', description: `Internal revenue and cost ${label}`, lines: [{ code: origin.account, debitMinor: origin.netMinor, creditMinor: 0 }, { code: counter.account, debitMinor: 0, creditMinor: origin.netMinor }] });
    }
  }
  // Acquisition accounting, subsidiary by subsidiary.
  const subsidiaries: SubsidiaryResult[] = [];
  const applied: AppliedAcquisition[] = [];
  const carryingByParent = new Map<string, number>();
  for (const member of members) {
    const acquisition = appliedAt(acquisitionFor(platform, group.groupId, member.tenantId), periodEnd);
    if (!acquisition || !found.has(member.tenantId)) continue;
    applied.push(appliedRef(acquisition, periodEnd));
    if (!memberIds.has(acquisition.parentTenantId)) {
      exceptions.push({ code: 'PARENT_NOT_IN_PERIMETER', detail: `${member.name}’s parent, ${acquisition.parentName}, is not a member of this consolidation: its investment cannot be eliminated.`, blocking: true });
      continue;
    }
    const parentAcquisition = appliedAt(acquisitionFor(platform, group.groupId, acquisition.parentTenantId), periodEnd);
    if (parentAcquisition && holdingAt(parentAcquisition, periodEnd) < 100) {
      exceptions.push({ code: 'INDIRECT_HOLDING', detail: `${member.name} is held through ${acquisition.parentName}, which is itself ${holdingAt(parentAcquisition, periodEnd)}% owned: the non-controlling interest then rests on effective interests through the chain, which is specialist and not built.`, blocking: true });
      continue;
    }
    const outcome = subsidiaryEliminations(platform, group.groupId, acquisition, periodEnd);
    exceptions.push(...outcome.exceptions);
    eliminations.push(...outcome.eliminations);
    if (outcome.result) {
      subsidiaries.push(outcome.result);
      carryingByParent.set(acquisition.parentTenantId, (carryingByParent.get(acquisition.parentTenantId) ?? 0) + outcome.result.investmentCarryingMinor);
    }
  }
  // Every investment a member holds is a subsidiary's whose acquisition is recorded, at the amount the records give.
  for (const [tenantId, release] of found) {
    const name = members.find((member) => member.tenantId === tenantId)!.name;
    const held = rowNet(release, '1400');
    const explained = carryingByParent.get(tenantId);
    if (explained === undefined) {
      if (held !== 0) basisReasons.push(`${name} holds investments (1400) with no approved acquisition of a member behind them: the investment cannot be eliminated against equity.`);
    } else if (explained !== held) {
      exceptions.push({ code: 'INVESTMENT_UNEXPLAINED', detail: `${name}’s investments (1400) stand at ${gbp(held)}; its recorded subsidiaries account for ${gbp(explained)}. The difference — another investment, or costs of an acquisition not capitalised — is resolved in its books or its records first.`, blocking: true });
    }
  }

  const known = (code: string): { name: string; type: AccountType; reportGroup: string } | undefined =>
    GROUP_ROWS[code] ?? STARTER_CHART.find((account) => account.code === code) ?? [...found.values()].flatMap((release) => release.rows).find((row) => row.code === code);
  for (const elimination of eliminations) {
    for (const line of elimination.lines) {
      let row = rows.get(line.code);
      if (!row) {
        const meta = known(line.code);
        if (!meta) {
          exceptions.push({ code: 'UNKNOWN_ACCOUNT', detail: `${elimination.description}: account ${line.code} is in no member’s books.`, blocking: true });
          continue;
        }
        row = { code: line.code, name: meta.name, type: meta.type, reportGroup: meta.reportGroup, entities: {}, eliminationMinor: 0, groupMinor: 0 };
        rows.set(line.code, row);
      }
      row.eliminationMinor += line.debitMinor - line.creditMinor;
    }
  }
  const finalRows = [...rows.values()]
    .map((row) => ({ ...row, groupMinor: Object.values(row.entities).reduce((sum, value) => sum + value, 0) + row.eliminationMinor }))
    .sort((a, b) => a.code.replace(/^G/, '').localeCompare(b.code.replace(/^G/, '')) || a.code.localeCompare(b.code));
  const total = (pick: (row: Row) => number, keep: (row: Row) => boolean) => finalRows.filter(keep).reduce((sum, row) => sum + pick(row), 0);
  const entitiesOf = (row: Row) => Object.values(row.entities).reduce((sum, value) => sum + value, 0);
  const isTurnover = (row: Row) => row.type === 'REVENUE' && row.reportGroup === 'Turnover';
  const isDirect = (row: Row) => row.type === 'EXPENSE' && row.reportGroup === DIRECT_COST_GROUP;
  const turnover = { entitiesMinor: -total(entitiesOf, isTurnover), eliminatedMinor: total((row) => row.eliminationMinor, isTurnover), groupMinor: -total((row) => row.groupMinor, isTurnover) };
  const costOfSales = { entitiesMinor: total(entitiesOf, isDirect), eliminatedMinor: -total((row) => row.eliminationMinor, isDirect), groupMinor: total((row) => row.groupMinor, isDirect) };
  const bridge = { turnover, costOfSales, grossProfit: { entitiesMinor: turnover.entitiesMinor - costOfSales.entitiesMinor, groupMinor: turnover.groupMinor - costOfSales.groupMinor } };
  const balanced = finalRows.reduce((sum, row) => sum + row.groupMinor, 0) === 0;
  if (!balanced) exceptions.push({ code: 'UNBALANCED', detail: 'The consolidated trial balance does not balance.', blocking: true });
  const basis: Consolidation['basis'] = basisReasons.length ? 'MANAGEMENT_AGGREGATION' : 'STATUTORY_CANDIDATE';
  // Who the profit and the equity belong to (FRS 102 9.20–9.21).
  const sumWhere = (keep: (row: Row) => boolean) => finalRows.filter(keep).reduce((sum, row) => sum + row.groupMinor, 0);
  const profitForYearMinor = -sumWhere((row) => row.type === 'REVENUE' || row.type === 'EXPENSE');
  const nonControllingMinor = sumWhere((row) => row.code === 'G3910');
  const equityMinor = -sumWhere((row) => row.type === 'EQUITY' || row.type === 'REVENUE' || row.type === 'EXPENSE');
  const equityNonControllingMinor = -sumWhere((row) => row.code === 'G3900');
  const attribution: Attribution = {
    profitForYearMinor,
    ownersOfParentMinor: profitForYearMinor - nonControllingMinor,
    nonControllingMinor,
    equityMinor,
    equityOwnersMinor: equityMinor - equityNonControllingMinor,
    equityNonControllingMinor,
    goodwillNetMinor: sumWhere((row) => row.code === 'G1450' || row.code === 'G1451'),
    negativeGoodwillNetMinor: -sumWhere((row) => row.code === 'G1452'),
  };
  const hash = hashOf(applied.length ? { groupId: group.groupId, periodEnd, members, releases, eliminations, acquisitions: applied } : { groupId: group.groupId, periodEnd, members, releases, eliminations });
  return { periodEnd, members, releases, rows: finalRows, eliminations, exceptions, bridge, basis, basisReasons, balanced, hash, acquisitions: applied, subsidiaries, attribution };
}

function commit(platform: Platform, actor: AuthContext, groupId: string, { eventType }: { eventType: string }, record: Consolidation): void {
  platform.ledger.commit({
    tenantId: groupId,
    projectId: governance(groupId),
    actor: { refType: 'User', refId: actor.actorId },
    source: 'WEB',
    correlationId: ulid(),
    eventType,
    entity: { refType: CONSOLIDATION, refId: `${groupId}/${record.id}` },
    nextState: { ...record } as unknown as Record<string, unknown>,
  });
}

export function consolidationOf(platform: Platform, groupId: string, periodEnd: string): (Consolidation & { current: boolean; staleMembers: string[] }) | null {
  const record = platform.ledger.get({ refType: CONSOLIDATION, refId: `${groupId}/${idOf(periodEnd)}` });
  if (!record || record.tenantId !== groupId) return null;
  const state = record.state as unknown as Consolidation;
  const staleMembers = staleReleases(platform, state.releases, state.periodEnd);
  const revised = state.releases.filter((entry) => releaseOf(platform, groupId, entry.tenantId, state.periodEnd)?.revision !== entry.revision).map((entry) => entry.tenantId);
  // An acquisition or a change in a holding approved, for any member, after it was prepared.
  const recorded = new Map((state.acquisitions ?? []).map((entry) => [entry.id, entry]));
  const regrouped = state.members
    .filter((member) => {
      const acquisition = acquisitionFor(platform, groupId, member.tenantId);
      const applies = appliedAt(acquisition, state.periodEnd);
      const now = applies ? appliedRef(applies, state.periodEnd) : undefined;
      const then = acquisition ? recorded.get(acquisition.id) : undefined;
      return hashOf(now ?? null) !== hashOf(then ?? null);
    })
    .map((member) => member.tenantId);
  const changed = [...new Set([...staleMembers, ...revised, ...regrouped])];
  return { ...state, current: changed.length === 0, staleMembers: changed };
}

export function consolidations(platform: Platform, groupId: string): Consolidation[] {
  return platform.ledger
    .listByTenant(groupId, CONSOLIDATION)
    .map((record) => record.state as unknown as Consolidation)
    .sort((a, b) => b.periodEnd.localeCompare(a.periodEnd));
}

/** Group finance prepares it from the workpaper it read; preparing again starts a new revision. */
export function prepareConsolidation(platform: Platform, actor: AuthContext, group: { groupId: string; companies: Array<{ tenantId: string; name: string }> }, input: { periodEnd: string; members: unknown; hash: string }): Consolidation {
  const paper = consolidationWorkpaper(platform, group, input);
  if (input.hash !== paper.hash) throw new DomainError('FINANCE_STALE_DECISION', 'The releases or the intercompany pairs changed after you read them. Reload the workpaper.', 409);
  const missing = paper.exceptions.find((entry) => entry.code === 'RELEASE_MISSING');
  if (missing) throw new DomainError('FINANCE_GROUP_RELEASE_MISSING', missing.detail, 409);
  const current = consolidationOf(platform, group.groupId, paper.periodEnd);
  if (current?.status === 'APPROVED' && current.current && current.hash === paper.hash) {
    throw new DomainError('FINANCE_CONSOLIDATION_STATE', 'This consolidation is approved and nothing behind it has changed.', 409);
  }
  const record: Consolidation = {
    id: idOf(paper.periodEnd),
    groupId: group.groupId,
    revision: (current?.revision ?? 0) + 1,
    ...paper,
    status: 'PREPARED',
    preparedBy: actor.actorId,
    preparedAt: nowIso(),
  };
  commit(platform, actor, group.groupId, { eventType: current ? 'FINANCE_CONSOLIDATION_REVISED' : 'FINANCE_CONSOLIDATION_PREPARED' }, record);
  return record;
}

/** A second person with group finance approves the frozen consolidation, if nothing blocks it and nothing behind it moved. */
export function approveConsolidation(platform: Platform, actor: AuthContext, groupId: string, periodEnd: string, input: { hash: string; note: string }): Consolidation {
  const current = consolidationOf(platform, groupId, isoDate(periodEnd, 'periodEnd'));
  if (!current) throw new NotFoundError('No consolidation of this group for that period end.');
  if (current.status !== 'PREPARED') throw new DomainError('FINANCE_CONSOLIDATION_STATE', 'Only a prepared consolidation is approved.', 409);
  if (current.preparedBy === actor.actorId) throw new DomainError('SEGREGATION_OF_DUTIES', 'Approving a consolidation needs someone other than the person who prepared it.', 403);
  if (input.hash !== current.hash) throw new DomainError('FINANCE_STALE_DECISION', 'The consolidation changed after you read it.', 409);
  if (!current.current) throw new DomainError('FINANCE_STALE_DECISION', 'A member’s books changed after the consolidation was prepared. Prepare it again.', 409);
  const blocking = current.exceptions.filter((entry) => entry.blocking);
  if (blocking.length) throw new DomainError('FINANCE_CONSOLIDATION_BLOCKED', blocking.map((entry) => `${entry.code}: ${entry.detail}`).join(' | '), 409);
  const { current: _current, staleMembers: _stale, ...rest } = current;
  const record: Consolidation = { ...rest, status: 'APPROVED', approvedBy: actor.actorId, approvedAt: nowIso(), approvalNote: text(input.note, 'note', 5, 1000) };
  commit(platform, actor, groupId, { eventType: 'FINANCE_CONSOLIDATION_APPROVED' }, record);
  return record;
}
