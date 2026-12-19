/**
 * Acquisition accounting and non-controlling interests (FRS 102 sections 9
 * and 19), kept by group finance on the group's record.
 *
 * A subsidiary's place in the group is recorded once, proposed by one member
 * of group finance and approved by another against its hash:
 *
 * - **Acquired** — the purchase method (FRS 102 19.6). The cost of the
 *   combination is the fair value of the consideration plus the costs directly
 *   attributable to it (19.11: unlike IFRS 3, FRS 102 capitalises them). The
 *   identifiable assets and liabilities are taken at fair value line by line,
 *   each adjustment with its basis (19.14); anything recognised that is not on
 *   the subsidiary's books — an intangible asset, a contingent liability — is
 *   its own line. The non-controlling interest is its share of that net amount
 *   (19.14A: FRS 102 has no full-goodwill option), so goodwill is the parent's
 *   alone: cost less the parent's share of the net fair value (19.22).
 *   Goodwill is amortised straight-line by month over its useful life; where
 *   that life cannot be estimated reliably it may not exceed ten years (19.23).
 *   Negative goodwill is shown below goodwill and released to profit — the part
 *   up to the fair value of the non-monetary assets acquired over the months
 *   they are recovered, the rest over the months expected to benefit (19.24);
 *   both periods are group finance's judgement, entered with their basis.
 * - **Incorporated** — the parent subscribed for the shares when the company
 *   was formed. No goodwill can arise: the investment is eliminated against
 *   the share capital it bought, and a subscription that does not equal the
 *   parent's share of that capital is refused.
 *
 * The figures at the acquisition date are read from the subsidiary's release
 * to the group at that date, so **the acquisition date is the last day of one
 * of the subsidiary's periods**. A date inside a period would need the books
 * cut off at that date, which a release does not hold: it is refused rather
 * than approximated. The group then consolidates the subsidiary's results only
 * from that date — its income and expense before it are eliminated with the
 * rest of its pre-acquisition equity.
 *
 * A later change in the parent's holding that keeps control is a transaction
 * between equity holders (FRS 102 9.19C–9.19D, formerly 22.19): no asset or
 * goodwill is remeasured and no gain or loss arises; the non-controlling
 * interest is adjusted to its new share of net assets and the difference from
 * the consideration goes to a reserve of the parent's equity. A change that
 * would lose control (9.18–9.19), control achieved in stages (19.11A), a
 * partly owned intermediate parent, and the provisional fair-value adjustments
 * of the measurement period (19.19) are specialist and refused with that
 * reason, never approximated.
 *
 * Sources: FRS 102 (FRC, current edition) paragraphs 9.18–9.20A, 19.6, 19.11,
 * 19.11A, 19.14, 19.14A, 19.19, 19.22–19.24; ICAEW helpsheets "Groups and
 * consolidated accounts under FRS 102" and "Accounting for groups under FRS
 * 102"; FRC staff education note on business combinations.
 */
import { DomainError, ForbiddenError, NotFoundError } from '../../core/errors.ts';
import { ulid } from '../../core/ids.ts';
import type { AuthContext } from '../../identity/auth.ts';
import type { Platform } from '../../platform.ts';
import { invalid, isoDate, oneOf, optionalText, text } from '../commercialrisk/common.ts';
import { financeAddDays } from './calc.ts';
import { STARTER_CHART, type AccountType } from './chart.ts';
import { gbp, hashOf, nowIso } from './common.ts';
import { GROUP_RELEASE, type GroupRelease } from './intercompany.ts';

export const ACQUISITION = 'FinanceGroupAcquisition';

/** Rows only a consolidation carries: none of them is in any company's books. */
export const GROUP_ROWS: Record<string, { name: string; type: AccountType; reportGroup: string }> = {
  G1450: { name: 'Goodwill', type: 'ASSET', reportGroup: 'Intangible assets' },
  G1451: { name: 'Goodwill — accumulated amortisation', type: 'ASSET', reportGroup: 'Intangible assets' },
  G1452: { name: 'Negative goodwill', type: 'ASSET', reportGroup: 'Intangible assets' },
  G1460: { name: 'Intangible assets recognised on acquisition', type: 'ASSET', reportGroup: 'Intangible assets' },
  G2275: { name: 'Contingent liabilities recognised on acquisition', type: 'LIABILITY', reportGroup: 'Provisions' },
  G3900: { name: 'Non-controlling interests', type: 'EQUITY', reportGroup: 'Non-controlling interests' },
  G3910: { name: 'Non-controlling interests’ share of profit for the year', type: 'EQUITY', reportGroup: 'Capital and reserves' },
  G3920: { name: 'Other reserve — changes in ownership interests', type: 'EQUITY', reportGroup: 'Capital and reserves' },
  G4950: { name: 'Negative goodwill released', type: 'REVENUE', reportGroup: 'Other operating income' },
  G6120: { name: 'Goodwill amortisation', type: 'EXPENSE', reportGroup: 'Administrative expenses' },
};

type Pattern = 'HELD' | 'STRAIGHT_LINE';
export type FairValueLine = { code: string; name: string; bookMinor: number; fairValueMinor: number; adjustmentMinor: number; basis: string; pattern: Pattern; months: number | null; releaseAccount: string | null };
export type RecognisedItem = { kind: 'INTANGIBLE_ASSET' | 'CONTINGENT_LIABILITY'; label: string; fairValueMinor: number; adjustmentMinor: number; basis: string; pattern: Pattern; months: number | null; releaseAccount: string | null };
type ReleaseRef = { releaseId: string; revision: number; trialBalanceHash: string };

export type HoldingChange = {
  id: string;
  date: string;
  fromPercent: number;
  toPercent: number;
  considerationMinor: number;
  /** A sale: what the parent took out of its investment, and where it recorded its own gain or loss. */
  carryingDerecognisedMinor: number | null;
  gainAccount: string | null;
  evidenceReference: string;
  release: ReleaseRef;
  netAssetsMinor: number;
  /** The non-controlling interest's line in the consolidation, debit positive as in the trial balance: negative (a credit) when it grows. */
  nciAdjustmentMinor: number;
  /** What goes to the parent's reserve: on a purchase a debit of the consideration less the interest bought out; on a sale a credit of the consideration less the interest created. */
  equityDifferenceMinor: number;
  hash: string;
  status: 'PROPOSED' | 'APPROVED' | 'RETURNED';
  proposedBy: string;
  proposedAt: string;
  decidedBy?: string;
  decidedAt?: string;
  note?: string;
};

export type Acquisition = {
  id: string;
  groupId: string;
  revision: number;
  parentTenantId: string;
  parentName: string;
  subsidiaryTenantId: string;
  subsidiaryName: string;
  kind: 'ACQUIRED' | 'INCORPORATED';
  acquisitionDate: string;
  percent: number;
  controlBasis: string;
  controlByOtherMeans: string | null;
  evidenceReference: string;
  consideration: Array<{ description: string; amountMinor: number; basis: string }>;
  attributableCostsMinor: number;
  costMinor: number;
  /** Incorporated: the share capital issued when it was formed, to every holder. */
  shareCapitalMinor: number | null;
  release: ReleaseRef | null;
  bookNetAssetsMinor: number;
  fairValueLines: FairValueLine[];
  recognised: RecognisedItem[];
  bookValuesStatement: string | null;
  netAssetsMinor: number;
  parentShareMinor: number;
  nciMinor: number;
  goodwillMinor: number;
  negativeGoodwillMinor: number;
  goodwillLife: { months: number; reliable: boolean; basis: string } | null;
  negativeGoodwill: { nonMonetaryFairValueMinor: number; recoveryMonths: number; benefitMonths: number; basis: string } | null;
  dividendIncomeAccount: string;
  changes: HoldingChange[];
  hash: string;
  status: 'PROPOSED' | 'APPROVED' | 'RETURNED';
  proposedBy: string;
  proposedAt: string;
  decidedBy?: string;
  decidedAt?: string;
  note?: string;
};

type GroupScope = { groupId: string; companies: Array<{ tenantId: string; name: string }> };

const governance = (groupId: string) => `${groupId}-governance`;
const idOf = (subsidiaryTenantId: string) => `ACQ-${subsidiaryTenantId}`;
/** Half away from zero, so a credit rounds as its debit would. */
export const half = (value: number): number => Math.sign(value) * Math.round(Math.abs(value));
export const shareOf = (percent: number, amountMinor: number): number => half((percent * amountMinor) / 100);
/** Whole months from one period end to another (never negative). */
export const monthsBetween = (from: string, to: string): number => Math.max(0, Number(to.slice(0, 4)) * 12 + Number(to.slice(5, 7)) - (Number(from.slice(0, 4)) * 12 + Number(from.slice(5, 7))));
const straight = (totalMinor: number, elapsed: number, months: number): number => half((totalMinor * Math.min(elapsed, months)) / months);

export function groupReleaseOf(platform: Platform, groupId: string, tenantId: string, periodEnd: string): GroupRelease | undefined {
  const record = platform.ledger.get({ refType: GROUP_RELEASE, refId: `${tenantId}/REL-${groupId}-${periodEnd}` });
  return record && record.tenantId === tenantId ? (record.state as unknown as GroupRelease) : undefined;
}

const refOf = (release: GroupRelease): ReleaseRef => ({ releaseId: release.id, revision: release.revision, trialBalanceHash: release.trialBalanceHash });
export const rowNet = (release: GroupRelease, code: string): number => release.rows.filter((row) => row.code === code).reduce((sum, row) => sum + row.netMinor, 0);
/** Net assets as the books state them: assets less liabilities, which is minus everything else on a balanced trial balance. */
export const bookEquity = (release: GroupRelease): number => -release.rows.filter((row) => row.type !== 'ASSET' && row.type !== 'LIABILITY').reduce((sum, row) => sum + row.netMinor, 0);

function pnlAccount(code: unknown, field: string, kinds: readonly AccountType[], releases: readonly GroupRelease[]): string {
  const value = text(code, field, 4, 8);
  const known = STARTER_CHART.find((account) => account.code === value)?.type ?? releases.flatMap((release) => release.rows).find((row) => row.code === value)?.type;
  if (!known || !kinds.includes(known)) invalid(field, `An account of the books that is ${kinds.map((kind) => kind.toLowerCase()).join(' or ')}`);
  return value;
}

function months(value: unknown, field: string, maximum = 600): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > maximum) invalid(field, `A whole number of months from 1 to ${maximum}`);
  return value;
}

function pounds(value: unknown, field: string, options: { positive?: boolean } = {}): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) invalid(field, 'A whole number of pence, not negative');
  if (options.positive && value === 0) invalid(field, 'Must be more than zero');
  return value;
}

function holdingPercent(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > 100) invalid(field, 'More than 0 and at most 100');
  if (Math.round(value * 10_000) !== value * 10_000) invalid(field, 'At most four decimal places');
  return value;
}

function release(platform: Platform, groupId: string, tenantId: string, date: string, field: string, name: string): GroupRelease {
  const found = groupReleaseOf(platform, groupId, tenantId, date);
  if (!found) {
    invalid(field, `The last day of one of ${name}’s periods, released to the group: the figures at that date are read from the release (a date inside a period would need a cut-off the releases do not hold)`);
  }
  return found;
}

function patterned(raw: Record<string, unknown>, at: string, releases: readonly GroupRelease[]): { pattern: Pattern; months: number | null; releaseAccount: string | null } {
  const pattern = oneOf(raw.pattern ?? 'HELD', `${at}.pattern`, ['HELD', 'STRAIGHT_LINE'] as const);
  if (pattern === 'HELD') return { pattern, months: null, releaseAccount: null };
  return { pattern, months: months(raw.months, `${at}.months`), releaseAccount: pnlAccount(raw.releaseAccount, `${at}.releaseAccount`, ['EXPENSE', 'REVENUE'], releases) };
}

function stored(platform: Platform, groupId: string, id: string): Acquisition | undefined {
  const record = platform.ledger.get({ refType: ACQUISITION, refId: `${groupId}/${id}` });
  return record && record.tenantId === groupId ? (record.state as unknown as Acquisition) : undefined;
}

export function acquisitions(platform: Platform, groupId: string): Acquisition[] {
  return platform.ledger
    .listByTenant(groupId, ACQUISITION)
    .map((record) => record.state as unknown as Acquisition)
    .sort((a, b) => a.acquisitionDate.localeCompare(b.acquisitionDate) || a.subsidiaryName.localeCompare(b.subsidiaryName));
}

function commit(platform: Platform, actor: AuthContext, groupId: string, { eventType }: { eventType: string }, record: Acquisition): void {
  platform.ledger.commit({
    tenantId: groupId,
    projectId: governance(groupId),
    actor: { refType: 'User', refId: actor.actorId },
    source: 'WEB',
    correlationId: ulid(),
    eventType,
    entity: { refType: ACQUISITION, refId: `${groupId}/${record.id}` },
    nextState: { ...record } as unknown as Record<string, unknown>,
  });
}

const contentOf = (record: Acquisition) => {
  const { hash: _hash, status: _status, proposedBy: _by, proposedAt: _at, decidedBy: _decidedBy, decidedAt: _decidedAt, note: _note, changes: _changes, revision: _revision, ...content } = record;
  return content;
};

/**
 * Group finance records how a company became the group's subsidiary. The
 * record is computed here — book values from the release, the net fair value,
 * goodwill and the non-controlling interest — and approved by somebody else.
 */
export function proposeAcquisition(platform: Platform, actor: AuthContext, group: GroupScope, input: Record<string, unknown>): Acquisition {
  if (actor.apiKey) throw new ForbiddenError('Recording an acquisition is done by a person signed in, never an API key', 'API_KEY_NOT_ALLOWED');
  const company = (value: unknown, field: string) => {
    const found = group.companies.find((candidate) => candidate.tenantId === value);
    if (!found) invalid(field, 'A company of this group');
    return found;
  };
  const parent = company(input.parentTenantId, 'parentTenantId');
  const subsidiary = company(input.subsidiaryTenantId, 'subsidiaryTenantId');
  if (parent.tenantId === subsidiary.tenantId) invalid('subsidiaryTenantId', 'Not the parent itself');
  const current = stored(platform, group.groupId, idOf(subsidiary.tenantId));
  if (current && current.status !== 'RETURNED') {
    throw new DomainError('FINANCE_ACQUISITION_EXISTS', current.status === 'APPROVED'
      ? `${subsidiary.name}’s acquisition is approved. A later change in the holding is recorded as a holding change; correcting provisional fair values in the measurement period (FRS 102 19.19) is specialist and not built.`
      : `${subsidiary.name}’s acquisition is waiting for a decision.`, 409);
  }
  const kind = oneOf(input.kind, 'kind', ['ACQUIRED', 'INCORPORATED'] as const);
  const percentHeld = holdingPercent(input.percent, 'percent');
  const controlBasis = text(input.controlBasis, 'controlBasis', 5, 500);
  const otherMeans = optionalText(input.controlByOtherMeans, 'controlByOtherMeans', 1000) ?? null;
  if (percentHeld <= 50 && (!otherMeans || otherMeans.length < 20)) {
    invalid('controlByOtherMeans', 'At 50% or less the parent controls only by other means (FRS 102 9.5): say what they are, in at least 20 characters');
  }
  if (typeof input.previouslyHeldPercent === 'number' && input.previouslyHeldPercent > 0) {
    throw new DomainError('FINANCE_SPECIALIST', 'Control achieved in stages — the parent held an interest before control passed (FRS 102 19.11A) — remeasures the earlier holding. That is specialist and not built here.', 422);
  }
  const evidenceReference = text(input.evidenceReference, 'evidenceReference', 3, 300);
  const consideration = (Array.isArray(input.consideration) ? input.consideration : []).map((entry, index) => {
    const value = (entry ?? {}) as Record<string, unknown>;
    return { description: text(value.description, `consideration[${index}].description`, 3, 200), amountMinor: pounds(value.amountMinor, `consideration[${index}].amountMinor`, { positive: true }), basis: text(value.basis, `consideration[${index}].basis`, 5, 500) };
  });
  if (consideration.length === 0) invalid('consideration', 'At least one item: what the parent gave, at its fair value');
  const considerationMinor = consideration.reduce((sum, entry) => sum + entry.amountMinor, 0);
  const dividendIncomeAccount = pnlAccount(input.dividendIncomeAccount, 'dividendIncomeAccount', ['REVENUE'], []);

  let base: Omit<Acquisition, 'hash' | 'status' | 'proposedBy' | 'proposedAt' | 'changes' | 'revision'>;
  if (kind === 'INCORPORATED') {
    const acquisitionDate = isoDate(input.acquisitionDate, 'acquisitionDate');
    if (acquisitionDate > nowIso().slice(0, 10)) invalid('acquisitionDate', 'Not in the future');
    const shareCapitalMinor = pounds(input.shareCapitalMinor, 'shareCapitalMinor', { positive: true });
    const expected = shareOf(percentHeld, shareCapitalMinor);
    if (considerationMinor !== expected) {
      invalid('consideration', `A subscription at incorporation buys the parent ${percentHeld}% of ${gbp(shareCapitalMinor)} — ${gbp(expected)}. A different amount is not a subscription for shares at their issue price; record it as acquired`);
    }
    if (input.attributableCostsMinor) invalid('attributableCostsMinor', 'A company formed by the parent has no business combination to attribute costs to');
    const nci = shareCapitalMinor - considerationMinor;
    base = {
      id: idOf(subsidiary.tenantId), groupId: group.groupId, parentTenantId: parent.tenantId, parentName: parent.name, subsidiaryTenantId: subsidiary.tenantId, subsidiaryName: subsidiary.name,
      kind, acquisitionDate, percent: percentHeld, controlBasis, controlByOtherMeans: otherMeans, evidenceReference, consideration, attributableCostsMinor: 0, costMinor: considerationMinor,
      shareCapitalMinor, release: null, bookNetAssetsMinor: shareCapitalMinor, fairValueLines: [], recognised: [], bookValuesStatement: null,
      netAssetsMinor: shareCapitalMinor, parentShareMinor: considerationMinor, nciMinor: nci, goodwillMinor: 0, negativeGoodwillMinor: 0, goodwillLife: null, negativeGoodwill: null, dividendIncomeAccount,
    };
  } else {
    const acquisitionDate = isoDate(input.acquisitionDate, 'acquisitionDate');
    const atAcquisition = release(platform, group.groupId, subsidiary.tenantId, acquisitionDate, 'acquisitionDate', subsidiary.name);
    const releases = [atAcquisition];
    const attributableCostsMinor = pounds(input.attributableCostsMinor ?? 0, 'attributableCostsMinor');
    const seen = new Set<string>();
    const fairValueLines: FairValueLine[] = (Array.isArray(input.fairValues) ? input.fairValues : []).map((entry, index) => {
      const value = (entry ?? {}) as Record<string, unknown>;
      const at = `fairValues[${index}]`;
      const code = text(value.code, `${at}.code`, 4, 8);
      const row = atAcquisition.rows.find((candidate) => candidate.code === code);
      if (!row || (row.type !== 'ASSET' && row.type !== 'LIABILITY')) invalid(`${at}.code`, `An asset or liability ${subsidiary.name} carried at ${acquisitionDate}`);
      if (seen.has(code)) invalid(`${at}.code`, 'Listed twice');
      seen.add(code);
      const fairValueMinor = pounds(value.fairValueMinor, `${at}.fairValueMinor`);
      // Fair values are entered as amounts; a liability is a credit on the trial balance.
      const signed = row.type === 'ASSET' ? fairValueMinor : -fairValueMinor;
      return { code, name: row.name, bookMinor: row.netMinor, fairValueMinor, adjustmentMinor: signed - row.netMinor, basis: text(value.basis, `${at}.basis`, 5, 500), ...patterned(value, at, releases) };
    });
    const recognised: RecognisedItem[] = (Array.isArray(input.recognised) ? input.recognised : []).map((entry, index) => {
      const value = (entry ?? {}) as Record<string, unknown>;
      const at = `recognised[${index}]`;
      const itemKind = oneOf(value.kind, `${at}.kind`, ['INTANGIBLE_ASSET', 'CONTINGENT_LIABILITY'] as const);
      const fairValueMinor = pounds(value.fairValueMinor, `${at}.fairValueMinor`, { positive: true });
      return { kind: itemKind, label: text(value.label, `${at}.label`, 3, 200), fairValueMinor, adjustmentMinor: itemKind === 'INTANGIBLE_ASSET' ? fairValueMinor : -fairValueMinor, basis: text(value.basis, `${at}.basis`, 5, 500), ...patterned(value, at, releases) };
    });
    const bookValuesStatement = text(input.bookValuesStatement, 'bookValuesStatement', 20, 1000);
    const bookNetAssetsMinor = bookEquity(atAcquisition);
    const netAssetsMinor = bookNetAssetsMinor + fairValueLines.reduce((sum, line) => sum + line.adjustmentMinor, 0) + recognised.reduce((sum, item) => sum + item.adjustmentMinor, 0);
    const costMinor = considerationMinor + attributableCostsMinor;
    const parentShareMinor = shareOf(percentHeld, netAssetsMinor);
    const difference = costMinor - parentShareMinor;
    let goodwillLife: Acquisition['goodwillLife'] = null;
    let negativeGoodwill: Acquisition['negativeGoodwill'] = null;
    if (difference > 0) {
      const life = (input.goodwillLife ?? {}) as Record<string, unknown>;
      const reliable = life.reliable === true;
      const lifeMonths = months(life.months, 'goodwillLife.months');
      if (!reliable && lifeMonths > 120) invalid('goodwillLife.months', 'Where the useful life cannot be estimated reliably it does not exceed ten years (FRS 102 19.23): 120 months at most');
      goodwillLife = { months: lifeMonths, reliable, basis: text(life.basis, 'goodwillLife.basis', 10, 1000) };
    } else if (difference < 0) {
      const raw = input.negativeGoodwill as Record<string, unknown> | undefined;
      if (!raw) invalid('negativeGoodwill', `The parent’s share of the net fair value exceeds the cost by ${gbp(-difference)}. Reassess the fair values (FRS 102 19.24); if it stands, give the fair value of the non-monetary assets acquired and the months over which they are recovered and over which the rest benefits`);
      negativeGoodwill = {
        nonMonetaryFairValueMinor: pounds(raw.nonMonetaryFairValueMinor, 'negativeGoodwill.nonMonetaryFairValueMinor'),
        recoveryMonths: months(raw.recoveryMonths, 'negativeGoodwill.recoveryMonths'),
        benefitMonths: months(raw.benefitMonths, 'negativeGoodwill.benefitMonths'),
        basis: text(raw.basis, 'negativeGoodwill.basis', 10, 1000),
      };
    }
    base = {
      id: idOf(subsidiary.tenantId), groupId: group.groupId, parentTenantId: parent.tenantId, parentName: parent.name, subsidiaryTenantId: subsidiary.tenantId, subsidiaryName: subsidiary.name,
      kind, acquisitionDate, percent: percentHeld, controlBasis, controlByOtherMeans: otherMeans, evidenceReference, consideration, attributableCostsMinor, costMinor,
      shareCapitalMinor: null, release: refOf(atAcquisition), bookNetAssetsMinor, fairValueLines, recognised, bookValuesStatement,
      netAssetsMinor, parentShareMinor, nciMinor: netAssetsMinor - parentShareMinor, goodwillMinor: Math.max(0, difference), negativeGoodwillMinor: Math.max(0, -difference), goodwillLife, negativeGoodwill, dividendIncomeAccount,
    };
  }
  const record: Acquisition = { ...base, revision: (current?.revision ?? 0) + 1, changes: [], hash: '', status: 'PROPOSED', proposedBy: actor.actorId, proposedAt: nowIso() };
  record.hash = hashOf(contentOf(record));
  if (current) commit(platform, actor, group.groupId, { eventType: 'FINANCE_GROUP_ACQUISITION_REVISED' }, record);
  else commit(platform, actor, group.groupId, { eventType: 'FINANCE_GROUP_ACQUISITION_PROPOSED' }, record);
  return record;
}

/** Another member of group finance approves the record against its hash, or returns it with the reason. */
export function decideAcquisition(platform: Platform, actor: AuthContext, groupId: string, id: string, input: { decision: unknown; hash: unknown; note: unknown }): Acquisition {
  if (actor.apiKey) throw new ForbiddenError('Deciding an acquisition is done by a person signed in, never an API key', 'API_KEY_NOT_ALLOWED');
  const current = stored(platform, groupId, id);
  if (!current) throw new NotFoundError('No acquisition of that company is recorded for this group.');
  if (current.status !== 'PROPOSED') throw new DomainError('FINANCE_ACQUISITION_STATE', 'Only a proposed acquisition is decided.', 409);
  if (current.proposedBy === actor.actorId) throw new ForbiddenError('Deciding an acquisition needs someone other than the person who recorded it.', 'SEGREGATION_OF_DUTIES');
  const decision = oneOf(input.decision, 'decision', ['APPROVE', 'RETURN'] as const);
  const note = text(input.note, 'note', 5, 1000);
  if (input.hash !== current.hash) throw new DomainError('FINANCE_STALE_DECISION', 'The acquisition changed after you read it. Reload it.', 409);
  if (decision === 'APPROVE') {
    if (current.release) {
      const now = groupReleaseOf(platform, groupId, current.subsidiaryTenantId, current.acquisitionDate);
      if (!now || now.trialBalanceHash !== current.release.trialBalanceHash) {
        throw new DomainError('FINANCE_STALE_DECISION', `${current.subsidiaryName}’s figures at ${current.acquisitionDate} were released again after this was recorded: its book values may have moved. Return it to be recorded again.`, 409);
      }
    }
    const record: Acquisition = { ...current, status: 'APPROVED', decidedBy: actor.actorId, decidedAt: nowIso(), note };
    commit(platform, actor, groupId, { eventType: 'FINANCE_GROUP_ACQUISITION_APPROVED' }, record);
    return record;
  }
  const record: Acquisition = { ...current, status: 'RETURNED', decidedBy: actor.actorId, decidedAt: nowIso(), note };
  commit(platform, actor, groupId, { eventType: 'FINANCE_GROUP_ACQUISITION_RETURNED' }, record);
  return record;
}

// ------------------------------------------------------------ measurement

/** Every adjustment to book value the acquisition made, where it sits in the consolidated trial balance, and how it is released. */
function adjustments(acquisition: Acquisition): Array<{ row: string; label: string; adjustmentMinor: number; pattern: Pattern; months: number | null; releaseAccount: string | null }> {
  return [
    ...acquisition.fairValueLines.filter((line) => line.adjustmentMinor !== 0).map((line) => ({ row: line.code, label: `${line.code} ${line.name}`, adjustmentMinor: line.adjustmentMinor, pattern: line.pattern, months: line.months, releaseAccount: line.releaseAccount })),
    ...acquisition.recognised.map((item) => ({ row: item.kind === 'INTANGIBLE_ASSET' ? 'G1460' : 'G2275', label: item.label, adjustmentMinor: item.adjustmentMinor, pattern: item.pattern, months: item.months, releaseAccount: item.releaseAccount })),
  ];
}

/** How much of the fair-value adjustments has been released through profit by a date. */
function releasedBy(acquisition: Acquisition, date: string): number {
  const elapsed = monthsBetween(acquisition.acquisitionDate, date);
  return adjustments(acquisition).reduce((sum, item) => sum + (item.pattern === 'STRAIGHT_LINE' && item.months ? straight(item.adjustmentMinor, elapsed, item.months) : 0), 0);
}

/** The subsidiary's net assets in the consolidation at a released date: book equity plus the fair-value adjustments still unreleased. */
function netAssetsAt(acquisition: Acquisition, atDate: GroupRelease): number {
  const adjusted = adjustments(acquisition).reduce((sum, item) => sum + item.adjustmentMinor, 0);
  return bookEquity(atDate) + adjusted - releasedBy(acquisition, atDate.periodEnd);
}

/** The holding at a date: the acquisition percentage moved by every approved change on or before it. */
export function holdingAt(acquisition: Acquisition, date: string): number {
  return acquisition.changes.filter((change) => change.status === 'APPROVED' && change.date <= date).reduce((_held, change) => change.toPercent, acquisition.percent);
}

/**
 * A change in the parent's holding that keeps control (FRS 102 9.19C–9.19D):
 * the non-controlling interest moves to its new share of the net assets at
 * the date, and the difference from the consideration is the parent's equity.
 */
export function proposeHoldingChange(platform: Platform, actor: AuthContext, groupId: string, id: string, input: Record<string, unknown>): Acquisition {
  if (actor.apiKey) throw new ForbiddenError('Recording a change in a holding is done by a person signed in, never an API key', 'API_KEY_NOT_ALLOWED');
  const current = stored(platform, groupId, id);
  if (!current) throw new NotFoundError('No acquisition of that company is recorded for this group.');
  if (current.status !== 'APPROVED') throw new DomainError('FINANCE_ACQUISITION_STATE', 'A holding changes only after the acquisition is approved.', 409);
  if (current.changes.some((change) => change.status === 'PROPOSED')) throw new DomainError('FINANCE_ACQUISITION_STATE', 'A change in this holding is waiting for a decision.', 409);
  const date = isoDate(input.date, 'date');
  const last = [current.acquisitionDate, ...current.changes.filter((change) => change.status === 'APPROVED').map((change) => change.date)].sort().at(-1)!;
  if (date <= last) invalid('date', `After ${last}, the last date this holding was recorded at`);
  const atDate = release(platform, groupId, current.subsidiaryTenantId, date, 'date', current.subsidiaryName);
  const fromPercent = holdingAt(current, date);
  const toPercent = holdingPercent(input.toPercent, 'toPercent');
  if (toPercent === fromPercent) invalid('toPercent', `The holding is ${fromPercent}% already`);
  if (toPercent <= 50) {
    throw new DomainError('FINANCE_SPECIALIST', `At ${toPercent}% the parent would lose control: deconsolidation, the gain or loss on disposal and any interest retained at fair value (FRS 102 9.18–9.19) are specialist and not built here.`, 422);
  }
  const considerationMinor = pounds(input.considerationMinor, 'considerationMinor', { positive: true });
  const evidenceReference = text(input.evidenceReference, 'evidenceReference', 3, 300);
  const selling = toPercent < fromPercent;
  const carryingDerecognisedMinor = selling ? pounds(input.carryingDerecognisedMinor, 'carryingDerecognisedMinor') : null;
  const gainAccount = selling ? pnlAccount(input.gainAccount, 'gainAccount', ['REVENUE', 'EXPENSE'], [atDate]) : null;
  const netAssetsMinor = netAssetsAt(current, atDate);
  // How much the non-controlling interest grows (negative when the parent buys
  // it out). The parent's reserve takes the rest of the consideration: a debit
  // on a purchase, a credit on a sale.
  const nciChange = shareOf(fromPercent - toPercent, netAssetsMinor);
  const equityDifferenceMinor = selling ? considerationMinor - nciChange : considerationMinor + nciChange;
  const change: HoldingChange = {
    id: `HC-${String(current.changes.length + 1).padStart(2, '0')}`,
    date,
    fromPercent,
    toPercent,
    considerationMinor,
    carryingDerecognisedMinor,
    gainAccount,
    evidenceReference,
    release: refOf(atDate),
    netAssetsMinor,
    nciAdjustmentMinor: -nciChange,
    equityDifferenceMinor,
    hash: '',
    status: 'PROPOSED',
    proposedBy: actor.actorId,
    proposedAt: nowIso(),
  };
  change.hash = hashOf({ ...change, hash: undefined, status: undefined, proposedBy: undefined, proposedAt: undefined });
  const record: Acquisition = { ...current, changes: [...current.changes, change] };
  commit(platform, actor, groupId, { eventType: 'FINANCE_GROUP_HOLDING_CHANGE_PROPOSED' }, record);
  return record;
}

export function decideHoldingChange(platform: Platform, actor: AuthContext, groupId: string, id: string, changeId: string, input: { decision: unknown; hash: unknown; note: unknown }): Acquisition {
  if (actor.apiKey) throw new ForbiddenError('Deciding a change in a holding is done by a person signed in, never an API key', 'API_KEY_NOT_ALLOWED');
  const current = stored(platform, groupId, id);
  if (!current) throw new NotFoundError('No acquisition of that company is recorded for this group.');
  const change = current.changes.find((entry) => entry.id === changeId);
  if (!change) throw new NotFoundError('No such change in this holding.');
  if (change.status !== 'PROPOSED') throw new DomainError('FINANCE_ACQUISITION_STATE', 'Only a proposed change is decided.', 409);
  if (change.proposedBy === actor.actorId) throw new ForbiddenError('Deciding a change in a holding needs someone other than the person who recorded it.', 'SEGREGATION_OF_DUTIES');
  const decision = oneOf(input.decision, 'decision', ['APPROVE', 'RETURN'] as const);
  const note = text(input.note, 'note', 5, 1000);
  if (input.hash !== change.hash) throw new DomainError('FINANCE_STALE_DECISION', 'The change was recorded again after you read it. Reload it.', 409);
  if (decision === 'APPROVE') {
    const now = groupReleaseOf(platform, groupId, current.subsidiaryTenantId, change.date);
    if (!now || now.trialBalanceHash !== change.release.trialBalanceHash) throw new DomainError('FINANCE_STALE_DECISION', `${current.subsidiaryName}’s figures at ${change.date} were released again after the change was recorded. Return it to be recorded again.`, 409);
  }
  const decided: HoldingChange = { ...change, status: decision === 'APPROVE' ? 'APPROVED' : 'RETURNED', decidedBy: actor.actorId, decidedAt: nowIso(), note };
  const record: Acquisition = { ...current, changes: current.changes.map((entry) => (entry.id === changeId ? decided : entry)) };
  if (decision === 'APPROVE') commit(platform, actor, groupId, { eventType: 'FINANCE_GROUP_HOLDING_CHANGE_APPROVED' }, record);
  else commit(platform, actor, groupId, { eventType: 'FINANCE_GROUP_HOLDING_CHANGE_RETURNED' }, record);
  return record;
}

// ------------------------------------------------------------ consolidation

export type GroupLine = { code: string; debitMinor: number; creditMinor: number };
export type SubsidiaryElimination = { pairId: string; kind: string; description: string; basis: string; lines: GroupLine[] };
type Exception = { code: string; detail: string; blocking: boolean };

export type SubsidiaryResult = {
  acquisitionId: string;
  tenantId: string;
  name: string;
  parentTenantId: string;
  kind: Acquisition['kind'];
  acquisitionDate: string;
  percent: number;
  netAssetsMinor: number;
  nciMinor: number;
  nciCheckMinor: number;
  profitForYearMinor: number;
  profitAttributableToNciMinor: number;
  goodwill: { costMinor: number; accumulatedMinor: number; netMinor: number; lifeMonths: number | null };
  negativeGoodwill: { amountMinor: number; releasedMinor: number; netMinor: number };
  investmentCarryingMinor: number;
};

const linesFrom = (amounts: Array<[string, number]>): GroupLine[] => {
  const merged = new Map<string, number>();
  for (const [code, amount] of amounts) merged.set(code, (merged.get(code) ?? 0) + amount);
  return [...merged].filter(([, amount]) => amount !== 0).map(([code, amount]) => ({ code, debitMinor: amount > 0 ? amount : 0, creditMinor: amount < 0 ? -amount : 0 }));
};

/**
 * The eliminations one subsidiary needs in the consolidation at a period end,
 * from its acquisition record and its releases. Each journal balances on its
 * own; the non-controlling interest the journals build is checked against its
 * share of the net assets computed directly.
 */
export function subsidiaryEliminations(platform: Platform, groupId: string, acquisition: Acquisition, periodEnd: string): { eliminations: SubsidiaryElimination[]; exceptions: Exception[]; result: SubsidiaryResult | null } {
  const exceptions: Exception[] = [];
  const name = acquisition.subsidiaryName;
  const atEnd = groupReleaseOf(platform, groupId, acquisition.subsidiaryTenantId, periodEnd);
  if (!atEnd) return { eliminations: [], exceptions, result: null }; // the perimeter already reports the missing release
  const yearStart = atEnd.yearStart;
  const previousYearEnd = financeAddDays(yearStart, -1);
  const start = acquisition.acquisitionDate;
  const approvedChanges = acquisition.changes.filter((change) => change.status === 'APPROVED' && change.date <= periodEnd).sort((a, b) => a.date.localeCompare(b.date));

  let atStart: GroupRelease | undefined;
  if (acquisition.kind === 'ACQUIRED') {
    atStart = groupReleaseOf(platform, groupId, acquisition.subsidiaryTenantId, start);
    if (!atStart || atStart.trialBalanceHash !== acquisition.release?.trialBalanceHash) {
      exceptions.push({ code: 'ACQUISITION_RELEASE_CHANGED', detail: `${name}’s figures at the acquisition date ${start} were released again after the acquisition was approved: the pre-acquisition equity and book values it rests on have moved. Record the acquisition again.`, blocking: true });
      return { eliminations: [], exceptions, result: null };
    }
  }
  for (const change of approvedChanges) {
    const now = groupReleaseOf(platform, groupId, acquisition.subsidiaryTenantId, change.date);
    if (!now || now.trialBalanceHash !== change.release.trialBalanceHash) {
      exceptions.push({ code: 'HOLDING_CHANGE_RELEASE_CHANGED', detail: `${name}’s figures at ${change.date}, where its holding changed, were released again after the change was approved.`, blocking: true });
      return { eliminations: [], exceptions, result: null };
    }
  }

  // The dates the subsidiary's figures are needed at: its start, each change, the previous year end where the year splits, and the period end.
  const divAt = (release: GroupRelease | undefined) => (release ? rowNet(release, '3200') : 0);
  const equityAt = (release: GroupRelease | undefined) => (release ? bookEquity(release) : (acquisition.shareCapitalMinor ?? 0));
  const boundaries: Array<{ date: string; release: GroupRelease | undefined }> = [{ date: start, release: atStart }];
  for (const change of approvedChanges) boundaries.push({ date: change.date, release: groupReleaseOf(platform, groupId, acquisition.subsidiaryTenantId, change.date) });
  const holdsNci = acquisition.percent < 100 || approvedChanges.some((change) => change.toPercent < 100);
  const paysDividends = divAt(atEnd) !== divAt(atStart);
  if (start < previousYearEnd && previousYearEnd < periodEnd && !boundaries.some((entry) => entry.date === previousYearEnd) && (holdsNci || paysDividends)) {
    const atYearEnd = groupReleaseOf(platform, groupId, acquisition.subsidiaryTenantId, previousYearEnd);
    if (!atYearEnd) {
      exceptions.push({ code: 'RELEASE_MISSING', detail: `${name} has not released its figures at the previous year end ${previousYearEnd}: the non-controlling interest’s share of this year’s profit and the dividends of this year are measured from there.`, blocking: true });
      return { eliminations: [], exceptions, result: null };
    }
    boundaries.push({ date: previousYearEnd, release: atYearEnd });
  }
  if (periodEnd !== start) boundaries.push({ date: periodEnd, release: atEnd });
  boundaries.sort((a, b) => a.date.localeCompare(b.date));

  // Share capital and other reserves may move only through a recorded change in the holding.
  for (let index = 1; index < boundaries.length; index++) {
    const before = boundaries[index - 1]!;
    const after = boundaries[index]!;
    for (const code of ['3000', '3300', '3400']) {
      const was = before.release ? rowNet(before.release, code) : code === '3000' ? -(acquisition.shareCapitalMinor ?? 0) : 0;
      const now = after.release ? rowNet(after.release, code) : 0;
      if (was !== now) {
        exceptions.push({
          code: 'EQUITY_MOVEMENT',
          detail: !before.release && code === '3400'
            ? `${name}’s books began after it was formed, with opening balance equity of ${gbp(-now)}: how much of it is the share capital the parent bought cannot be read from the release. Put the share capital on 3000 in its books, or record it as acquired at a released period end.`
            : `${name}’s ${code === '3000' ? 'share capital' : code === '3400' ? 'opening balance equity' : 'drawings'} moved between ${before.date} and ${after.date}. A share issue or buy-back changes the holding and needs recording; any other movement of capital is specialist and not built.`,
          blocking: true,
        });
        return { eliminations: [], exceptions, result: null };
      }
    }
  }

  const eliminations: SubsidiaryElimination[] = [];
  const isThisYear = (date: string) => date >= yearStart;
  // 1. At acquisition: pre-acquisition equity out, fair values in, investment out, goodwill and NCI in.
  const acquisitionLines: Array<[string, number]> = [];
  if (acquisition.kind === 'ACQUIRED' && atStart) {
    for (const row of atStart.rows) {
      if (row.type === 'EQUITY') acquisitionLines.push([row.code, -row.netMinor]);
      else if (row.type === 'REVENUE' || row.type === 'EXPENSE') acquisitionLines.push([isThisYear(start) ? row.code : '3100', -row.netMinor]);
    }
    for (const item of adjustments(acquisition)) acquisitionLines.push([item.row, item.adjustmentMinor]);
    if (acquisition.goodwillMinor) acquisitionLines.push(['G1450', acquisition.goodwillMinor]);
    if (acquisition.negativeGoodwillMinor) acquisitionLines.push(['G1452', -acquisition.negativeGoodwillMinor]);
  } else {
    acquisitionLines.push(['3000', acquisition.shareCapitalMinor ?? 0]);
  }
  acquisitionLines.push(['1400', -acquisition.costMinor], ['G3900', -acquisition.nciMinor]);
  eliminations.push({
    pairId: acquisition.id,
    kind: 'ACQUISITION',
    description: acquisition.kind === 'ACQUIRED'
      ? `${name} acquired ${start}: ${acquisition.percent}% for ${gbp(acquisition.costMinor)} against net assets at fair value of ${gbp(acquisition.netAssetsMinor)}; pre-acquisition equity and results eliminated`
      : `${name} formed by the parent ${start}: the investment of ${gbp(acquisition.costMinor)} eliminated against the share capital it bought`,
    basis: acquisition.kind === 'ACQUIRED' ? 'FRS 102 19.6, 19.11, 19.14–19.14A, 19.22; 9.13' : 'FRS 102 9.13',
    lines: linesFrom(acquisitionLines),
  });

  // 2. Fair-value adjustments released since, through the account each was released to.
  const releaseLines: Array<[string, number]> = [];
  const thisYearFrom = previousYearEnd > start ? previousYearEnd : start;
  for (const item of adjustments(acquisition)) {
    if (item.pattern !== 'STRAIGHT_LINE' || !item.months || !item.releaseAccount) continue;
    const total = straight(item.adjustmentMinor, monthsBetween(start, periodEnd), item.months);
    const before = straight(item.adjustmentMinor, monthsBetween(start, thisYearFrom), item.months);
    releaseLines.push([item.row, -total], [item.releaseAccount, total - before], ['3100', before]);
  }
  if (releaseLines.some(([, amount]) => amount !== 0)) {
    eliminations.push({ pairId: acquisition.id, kind: 'FAIR_VALUE_RELEASE', description: `${name}: fair-value adjustments released over the months stated, to ${periodEnd}`, basis: 'FRS 102 19.14; the release pattern stated with each adjustment', lines: linesFrom(releaseLines) });
  }

  // 3. Goodwill amortised by month; negative goodwill released.
  const elapsed = monthsBetween(start, periodEnd);
  const elapsedBefore = monthsBetween(start, thisYearFrom);
  let accumulated = 0;
  if (acquisition.goodwillMinor && acquisition.goodwillLife) {
    accumulated = straight(acquisition.goodwillMinor, elapsed, acquisition.goodwillLife.months);
    const before = straight(acquisition.goodwillMinor, elapsedBefore, acquisition.goodwillLife.months);
    if (accumulated) eliminations.push({ pairId: acquisition.id, kind: 'GOODWILL_AMORTISATION', description: `${name}: goodwill of ${gbp(acquisition.goodwillMinor)} amortised straight-line over ${acquisition.goodwillLife.months} months, ${Math.min(elapsed, acquisition.goodwillLife.months)} to ${periodEnd}`, basis: 'FRS 102 19.23', lines: linesFrom([['G1451', -accumulated], ['G6120', accumulated - before], ['3100', before]]) });
  }
  let negativeReleased = 0;
  if (acquisition.negativeGoodwillMinor && acquisition.negativeGoodwill) {
    const plan = acquisition.negativeGoodwill;
    const recovered = Math.min(acquisition.negativeGoodwillMinor, plan.nonMonetaryFairValueMinor);
    const rest = acquisition.negativeGoodwillMinor - recovered;
    const at = (months: number) => straight(recovered, months, plan.recoveryMonths) + straight(rest, months, plan.benefitMonths);
    negativeReleased = at(elapsed);
    const before = at(elapsedBefore);
    if (negativeReleased) eliminations.push({ pairId: acquisition.id, kind: 'NEGATIVE_GOODWILL_RELEASE', description: `${name}: negative goodwill released — ${gbp(recovered)} over ${plan.recoveryMonths} months as the non-monetary assets are recovered, ${gbp(rest)} over ${plan.benefitMonths} months`, basis: 'FRS 102 19.24', lines: linesFrom([['G1452', negativeReleased], ['G4950', -(negativeReleased - before)], ['3100', -before]]) });
  }

  // 4. Changes in the holding: transactions between equity holders.
  let investmentCarryingMinor = acquisition.costMinor;
  let nciFromChanges = 0;
  for (const change of approvedChanges) {
    const lines: Array<[string, number]> = [];
    if (change.toPercent > change.fromPercent) {
      investmentCarryingMinor += change.considerationMinor;
      lines.push(['1400', -change.considerationMinor], ['G3900', change.nciAdjustmentMinor], ['G3920', change.equityDifferenceMinor]);
    } else {
      const carrying = change.carryingDerecognisedMinor ?? 0;
      investmentCarryingMinor -= carrying;
      lines.push(['1400', carrying], [isThisYear(change.date) && change.gainAccount ? change.gainAccount : '3100', change.considerationMinor - carrying], ['G3900', change.nciAdjustmentMinor], ['G3920', -change.equityDifferenceMinor]);
    }
    nciFromChanges -= change.nciAdjustmentMinor;
    eliminations.push({ pairId: acquisition.id, kind: 'HOLDING_CHANGE', description: `${name} ${change.date}: holding ${change.fromPercent}% → ${change.toPercent}% for ${gbp(change.considerationMinor)}; the non-controlling interest moves by ${gbp(Math.abs(change.nciAdjustmentMinor))} and ${gbp(Math.abs(change.equityDifferenceMinor))} goes to the parent’s equity, no gain or loss`, basis: 'FRS 102 9.19C–9.19D (formerly 22.19)', lines: linesFrom(lines) });
  }

  // 5. Results and dividends since acquisition, shared by holding, segment by segment.
  let nciProfitThisYear = 0;
  let nciProfitBefore = 0;
  let nciDividends = 0;
  let parentDividendsThisYear = 0;
  let parentDividendsBefore = 0;
  for (let index = 1; index < boundaries.length; index++) {
    const from = boundaries[index - 1]!;
    const to = boundaries[index]!;
    const held = holdingAt(acquisition, from.date);
    const dividends = divAt(to.release) - divAt(from.release);
    const released = releasedBy(acquisition, to.date) - releasedBy(acquisition, from.date);
    const profit = equityAt(to.release) - equityAt(from.release) + dividends - released;
    const nciProfit = shareOf(100 - held, profit);
    const nciDividend = shareOf(100 - held, dividends);
    nciDividends += nciDividend;
    if (from.date >= previousYearEnd) {
      nciProfitThisYear += nciProfit;
      parentDividendsThisYear += dividends - nciDividend;
    } else {
      nciProfitBefore += nciProfit;
      parentDividendsBefore += dividends - nciDividend;
    }
  }
  const nciProfit = nciProfitThisYear + nciProfitBefore;
  if (nciProfit || nciDividends) {
    eliminations.push({ pairId: acquisition.id, kind: 'NCI_SHARE', description: `${name}: the non-controlling interest’s share of results since acquisition (${gbp(nciProfitThisYear)} this year) and of the dividends paid to it`, basis: 'FRS 102 9.13(d), 9.20', lines: linesFrom([['G3900', -(nciProfit - nciDividends)], ['G3910', nciProfitThisYear], ['3100', nciProfitBefore], ['3200', -nciDividends]]) });
  }
  const parentDividends = parentDividendsThisYear + parentDividendsBefore;
  if (parentDividends) {
    eliminations.push({ pairId: acquisition.id, kind: 'INTRAGROUP_DIVIDEND', description: `${name}: dividends paid to ${acquisition.parentName} since acquisition (${gbp(parentDividendsThisYear)} this year, against its ${acquisition.dividendIncomeAccount})`, basis: 'FRS 102 9.15', lines: linesFrom([['3200', -parentDividends], [acquisition.dividendIncomeAccount, parentDividendsThisYear], ['3100', parentDividendsBefore]]) });
    const parentAtEnd = groupReleaseOf(platform, groupId, acquisition.parentTenantId, periodEnd);
    const recorded = parentAtEnd ? -rowNet(parentAtEnd, acquisition.dividendIncomeAccount) : 0;
    if (recorded < parentDividendsThisYear) {
      exceptions.push({ code: 'INTRAGROUP_DIVIDEND', detail: `${name} paid ${acquisition.parentName} ${gbp(parentDividendsThisYear)} this year, but ${acquisition.parentName}’s ${acquisition.dividendIncomeAccount} holds ${gbp(recorded)} of income at ${periodEnd}. The parent records the dividend before it is eliminated.`, blocking: true });
    }
  }

  // The subsidiary's profit for the year in the consolidation: this year's results since acquisition, after fair-value releases.
  const pnlOf = (release: GroupRelease) => -release.rows.filter((row) => row.type === 'REVENUE' || row.type === 'EXPENSE').reduce((sum, row) => sum + row.netMinor, 0);
  const preAcquisitionThisYear = atStart && isThisYear(start) ? pnlOf(atStart) : 0;
  const profitForYearMinor = pnlOf(atEnd) - preAcquisitionThisYear - (releasedBy(acquisition, periodEnd) - releasedBy(acquisition, thisYearFrom));

  // The NCI the journals built, against its share of the net assets now.
  const netAssetsMinor = acquisition.kind === 'ACQUIRED' ? netAssetsAt(acquisition, atEnd) : bookEquity(atEnd);
  const heldNow = holdingAt(acquisition, periodEnd);
  const nciMinor = acquisition.nciMinor + nciFromChanges + nciProfit - nciDividends;
  const nciCheckMinor = netAssetsMinor - shareOf(heldNow, netAssetsMinor);
  const tolerance = 2 * boundaries.length + approvedChanges.length + 1;
  if (Math.abs(nciMinor - nciCheckMinor) > tolerance) {
    exceptions.push({ code: 'NCI_CHECK', detail: `${name}: the non-controlling interest built from the acquisition, changes and results is ${gbp(nciMinor)}; ${100 - heldNow}% of its net assets of ${gbp(netAssetsMinor)} is ${gbp(nciCheckMinor)}.`, blocking: true });
  }
  return {
    eliminations,
    exceptions,
    result: {
      acquisitionId: acquisition.id,
      tenantId: acquisition.subsidiaryTenantId,
      name,
      parentTenantId: acquisition.parentTenantId,
      kind: acquisition.kind,
      acquisitionDate: start,
      percent: heldNow,
      netAssetsMinor,
      nciMinor,
      nciCheckMinor,
      profitForYearMinor,
      profitAttributableToNciMinor: nciProfitThisYear,
      goodwill: { costMinor: acquisition.goodwillMinor, accumulatedMinor: accumulated, netMinor: acquisition.goodwillMinor - accumulated, lifeMonths: acquisition.goodwillLife?.months ?? null },
      negativeGoodwill: { amountMinor: acquisition.negativeGoodwillMinor, releasedMinor: negativeReleased, netMinor: acquisition.negativeGoodwillMinor - negativeReleased },
      investmentCarryingMinor,
    },
  };
}

export const acquisitionFor = (platform: Platform, groupId: string, subsidiaryTenantId: string): Acquisition | undefined => stored(platform, groupId, idOf(subsidiaryTenantId));
