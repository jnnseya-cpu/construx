import { DomainError } from '../../core/errors.ts';
import type { EngineContext } from '../../engines/context.ts';
import { isoDate, tenantProject } from '../commercialrisk/common.ts';
import { DIRECT_COST_GROUP, type AccountType } from './chart.ts';
import { guardRead, hashOf, nowIso } from './common.ts';
import { postedLines, watermark } from './ledger.ts';
import { chart, requireSettings, yearStartOf } from './setup.ts';

/**
 * The reports the books give (specification §13.4): trial balance, profit and
 * loss, balance sheet and the general ledger behind each figure.
 *
 * Every report is a picture of the posted sequence at a point — it carries the
 * sequence number and chain hash it was drawn from, the as-of date, the
 * currency and the filters, so two people comparing numbers can see whether
 * they are looking at the same books. Nothing here is stored: each is
 * recomputed from the immutable journals.
 *
 * **Retained earnings are not posted at year end.** Income and expense
 * accounts show the current financial year's movements; everything they
 * carried before the year started is presented in retained earnings. The
 * trial balance always balances because the same lines are counted once,
 * either side of the year boundary.
 */

export type Basis = {
  legalName: string;
  companyNumber: string | null;
  framework: string;
  currency: 'GBP';
  label: string;
  generatedAt: string;
  ledgerSequence: number;
  ledgerHash: string | null;
  filters: Record<string, string>;
};

function basis(ctx: EngineContext, filters: Record<string, string>): Basis {
  const settings = requireSettings(ctx);
  const head = watermark(ctx);
  return {
    legalName: settings.legalName,
    companyNumber: settings.companyNumber,
    framework: settings.framework,
    currency: 'GBP',
    label: 'Management report from the posted ledger — not statutory accounts',
    generatedAt: nowIso(),
    ledgerSequence: head.sequence,
    ledgerHash: head.chainHash,
    filters,
  };
}

const isPnl = (type: AccountType) => type === 'REVENUE' || type === 'EXPENSE';
const RETAINED_EARNINGS = '3100';

function yearStart(ctx: EngineContext, date: string): string {
  const start = yearStartOf(ctx, date);
  if (!start) throw new DomainError('FINANCE_NO_PERIOD', `No financial year of these books covers ${date}.`, 422, [{ field: 'asOf', message: 'Inside a financial year' }]);
  return start;
}

export type TrialBalanceRow = { code: string; name: string; type: AccountType; reportGroup: string; debitMinor: number; creditMinor: number; netMinor: number };

/** Account balances at a date, debit positive. */
function balancesAt(ctx: EngineContext, asOf: string, projectId?: string): Map<string, number> {
  const start = yearStart(ctx, asOf);
  const accounts = new Map(chart(ctx).map((account) => [account.code, account]));
  const net = new Map<string, number>();
  for (const line of postedLines(ctx, { to: asOf, ...(projectId ? { projectId } : {}) })) {
    const account = accounts.get(line.account);
    if (!account) continue;
    const amount = line.debitMinor - line.creditMinor;
    const target = isPnl(account.type) && line.accountingDate < start ? RETAINED_EARNINGS : line.account;
    net.set(target, (net.get(target) ?? 0) + amount);
  }
  return net;
}

export function trialBalance(ctx: EngineContext, input: { asOf: string }): { basis: Basis; asOf: string; yearStart: string; rows: TrialBalanceRow[]; totals: { debitMinor: number; creditMinor: number }; balanced: boolean; hash: string } {
  guardRead(ctx);
  requireSettings(ctx);
  const asOf = isoDate(input.asOf, 'asOf');
  const net = balancesAt(ctx, asOf);
  const rows: TrialBalanceRow[] = chart(ctx)
    .filter((account) => net.has(account.code) && net.get(account.code) !== 0)
    .map((account) => {
      const value = net.get(account.code) ?? 0;
      return { code: account.code, name: account.name, type: account.type, reportGroup: account.reportGroup, debitMinor: value > 0 ? value : 0, creditMinor: value < 0 ? -value : 0, netMinor: value };
    });
  const totals = rows.reduce((sum, row) => ({ debitMinor: sum.debitMinor + row.debitMinor, creditMinor: sum.creditMinor + row.creditMinor }), { debitMinor: 0, creditMinor: 0 });
  return { basis: basis(ctx, { asOf }), asOf, yearStart: yearStart(ctx, asOf), rows, totals, balanced: totals.debitMinor === totals.creditMinor, hash: hashOf({ asOf, rows }) };
}

export type ReportLine = { code: string; name: string; amountMinor: number };
export type ReportSection = { group: string; lines: ReportLine[]; totalMinor: number };

const PNL_ORDER = ['Turnover', DIRECT_COST_GROUP, 'Administrative expenses', 'Other operating income', 'Interest payable', 'Other gains and losses', 'Tax on profit'];

/**
 * Profit and loss for a range of accounting dates, optionally for one project.
 * Revenue and other income are shown positive; costs are shown positive and
 * subtracted. Margins with no turnover are null, with the reason.
 */
export function profitAndLoss(ctx: EngineContext, input: { from: string; to: string; projectId?: string }) {
  guardRead(ctx);
  requireSettings(ctx);
  const from = isoDate(input.from, 'from');
  const to = isoDate(input.to, 'to');
  if (to < from) throw new DomainError('FIELD_INVALID', 'The range ends before it starts', 422, [{ field: 'to', message: 'On or after from' }]);
  const projectId = input.projectId ? tenantProject(ctx, input.projectId).projectId : undefined;
  const accounts = chart(ctx);
  const byAccount = new Map<string, number>();
  for (const line of postedLines(ctx, { from, to, ...(projectId ? { projectId } : {}) })) {
    byAccount.set(line.account, (byAccount.get(line.account) ?? 0) + line.debitMinor - line.creditMinor);
  }
  const sections: ReportSection[] = [];
  const groups = [...new Set([...PNL_ORDER, ...accounts.filter((account) => isPnl(account.type)).map((account) => account.reportGroup)])];
  for (const group of groups) {
    const lines = accounts
      .filter((account) => isPnl(account.type) && account.reportGroup === group && (byAccount.get(account.code) ?? 0) !== 0)
      .map((account) => {
        const debitPositive = byAccount.get(account.code) ?? 0;
        // Income reads positive as a credit; a cost reads positive as a debit.
        return { code: account.code, name: account.name, amountMinor: account.type === 'REVENUE' ? -debitPositive : debitPositive, type: account.type };
      });
    if (lines.length === 0) continue;
    sections.push({ group, lines: lines.map(({ type: _type, ...rest }) => rest), totalMinor: lines.reduce((sum, line) => sum + line.amountMinor, 0) });
  }
  const total = (group: string) => sections.find((section) => section.group === group)?.totalMinor ?? 0;
  const turnover = total('Turnover');
  const costOfSales = total(DIRECT_COST_GROUP);
  const grossProfit = turnover - costOfSales;
  const operatingProfit = grossProfit - total('Administrative expenses') + total('Other operating income');
  const extraGroups = sections.filter((section) => !PNL_ORDER.includes(section.group));
  const otherExpense = extraGroups.reduce((sum, section) => sum + section.totalMinor, 0);
  const profitBeforeTax = operatingProfit - total('Interest payable') - total('Other gains and losses') - otherExpense;
  const profitAfterTax = profitBeforeTax - total('Tax on profit');
  const margin = (value: number) => (turnover > 0 ? { valueBp: Math.round((value * 10_000) / turnover), reason: null } : { valueBp: null, reason: 'No turnover in this range: a margin has no denominator.' });
  return {
    basis: basis(ctx, { from, to, ...(projectId ? { projectId } : {}) }),
    from,
    to,
    sections,
    summary: { turnoverMinor: turnover, costOfSalesMinor: costOfSales, grossProfitMinor: grossProfit, grossMargin: margin(grossProfit), operatingProfitMinor: operatingProfit, profitBeforeTaxMinor: profitBeforeTax, profitAfterTaxMinor: profitAfterTax, netMargin: margin(profitAfterTax) },
  };
}

/** Balance sheet at a date. Assets positive; liabilities and equity positive as credits. */
export function balanceSheet(ctx: EngineContext, input: { asOf: string }) {
  guardRead(ctx);
  requireSettings(ctx);
  const asOf = isoDate(input.asOf, 'asOf');
  const start = yearStart(ctx, asOf);
  const net = balancesAt(ctx, asOf);
  const accounts = chart(ctx);
  const section = (type: AccountType): ReportSection[] => {
    const groups = [...new Set(accounts.filter((account) => account.type === type).map((account) => account.reportGroup))];
    return groups
      .map((group) => {
        const lines = accounts
          .filter((account) => account.type === type && account.reportGroup === group && (net.get(account.code) ?? 0) !== 0)
          .map((account) => ({ code: account.code, name: account.name, amountMinor: type === 'ASSET' ? (net.get(account.code) ?? 0) : -(net.get(account.code) ?? 0) }));
        return { group, lines, totalMinor: lines.reduce((sum, line) => sum + line.amountMinor, 0) };
      })
      .filter((entry) => entry.lines.length > 0);
  };
  const assets = section('ASSET');
  const liabilities = section('LIABILITY');
  const equity = section('EQUITY');
  // The current year's profit, not yet in retained earnings.
  const currentYearProfit = -accounts.filter((account) => isPnl(account.type)).reduce((sum, account) => sum + (net.get(account.code) ?? 0), 0);
  const sum = (sections: ReportSection[]) => sections.reduce((total, entry) => total + entry.totalMinor, 0);
  const totalAssets = sum(assets);
  const totalLiabilities = sum(liabilities);
  const totalEquity = sum(equity) + currentYearProfit;
  const restrictedCashMinor = accounts.filter((account) => account.restricted).reduce((total, account) => total + (net.get(account.code) ?? 0), 0);
  return {
    basis: basis(ctx, { asOf }),
    asOf,
    yearStart: start,
    assets,
    liabilities,
    equity,
    currentYearProfitMinor: currentYearProfit,
    totals: { assetsMinor: totalAssets, liabilitiesMinor: totalLiabilities, netAssetsMinor: totalAssets - totalLiabilities, equityMinor: totalEquity },
    restrictedCashMinor,
    balanced: totalAssets - totalLiabilities === totalEquity,
  };
}

/** Every posted line on one account in a range, with the balance brought forward and running. */
export function generalLedger(ctx: EngineContext, input: { account: string; from: string; to: string; projectId?: string }) {
  guardRead(ctx);
  requireSettings(ctx);
  const from = isoDate(input.from, 'from');
  const to = isoDate(input.to, 'to');
  const account = chart(ctx).find((entry) => entry.code === input.account);
  if (!account) throw new DomainError('FINANCE_ACCOUNT_UNKNOWN', `No account ${input.account}.`, 404);
  const projectId = input.projectId ? tenantProject(ctx, input.projectId).projectId : undefined;
  // A P&L account opens the financial year at nil; a balance-sheet account carries forward.
  const openFrom = isPnl(account.type) ? yearStart(ctx, from) : undefined;
  const opening = postedLines(ctx, { account: account.code, ...(projectId ? { projectId } : {}) })
    .filter((line) => line.accountingDate < from && (!openFrom || line.accountingDate >= openFrom))
    .reduce((total, line) => total + line.debitMinor - line.creditMinor, 0);
  let running = opening;
  const lines = postedLines(ctx, { account: account.code, from, to, ...(projectId ? { projectId } : {}) }).map((line) => {
    running += line.debitMinor - line.creditMinor;
    return { journalId: line.journalId, sequence: line.sequence, accountingDate: line.accountingDate, kind: line.kind, narrative: line.narrative, description: line.description ?? null, projectId: line.projectId ?? null, subledger: line.subledger ?? null, debitMinor: line.debitMinor, creditMinor: line.creditMinor, balanceMinor: running };
  });
  return { basis: basis(ctx, { account: account.code, from, to, ...(projectId ? { projectId } : {}) }), account: { code: account.code, name: account.name, type: account.type, normalBalance: account.normalBalance }, openingMinor: opening, closingMinor: running, lines };
}
