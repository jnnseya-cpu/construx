import { DomainError } from '../../core/errors.ts';
import type { EngineContext } from '../../engines/context.ts';
import { isoDate, oneOf, tenantProject } from '../commercialrisk/common.ts';
import { budgetForRange } from './budget.ts';
import { financeAddDays, financeAddMonths } from './calc.ts';
import { DIRECT_COST_GROUP, type AccountType } from './chart.ts';
import { guardRead, hashOf, nowIso, states } from './common.ts';
import { accountBalance, postedJournals, postedLines, watermark } from './ledger.ts';
import { AGE_BUCKETS, ageBucket, purchaseLedger } from './p2p.ts';
import { salesLedger } from './receivables.ts';
import { chart, PERIOD, requireSettings, yearStartOf, type FinancePeriod } from './setup.ts';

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
  const byAccount = new Map<string, number>();
  for (const line of postedLines(ctx, { from, to, ...(projectId ? { projectId } : {}) })) {
    byAccount.set(line.account, (byAccount.get(line.account) ?? 0) + line.debitMinor - line.creditMinor);
  }
  return { basis: basis(ctx, { from, to, ...(projectId ? { projectId } : {}) }), from, to, ...pnlFrom(chart(ctx), byAccount) };
}

/**
 * The profit and loss shape from account movements (debit positive): sections
 * in the order the P&L reads, and the summary. One computation, whether the
 * movements are the posted ledger's or an approved budget's.
 */
function pnlFrom(accounts: ReturnType<typeof chart>, byAccount: Map<string, number>) {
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

// ------------------------------------------------------- management reports

const days = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

type Column = { key: string; label: string; from: string; to: string; byAccount: Map<string, number> | null; reason: string | null; note?: string };

/**
 * Profit and loss with its comparatives (§13.4): the range, the range before
 * it, the same range a year earlier, the financial year to date, and — for
 * the company — the approved budget with the variance to it. A column the
 * books cannot give (before they began; no approved budget for whole months)
 * is empty with the reason, never nil.
 */
export function comparativePnl(ctx: EngineContext, input: { from: string; to: string; projectId?: string }) {
  guardRead(ctx);
  const settings = requireSettings(ctx);
  const from = isoDate(input.from, 'from');
  const to = isoDate(input.to, 'to');
  if (to < from) throw new DomainError('FIELD_INVALID', 'The range ends before it starts', 422, [{ field: 'to', message: 'On or after from' }]);
  const projectId = input.projectId ? tenantProject(ctx, input.projectId).projectId : undefined;
  const accounts = chart(ctx);
  const periods = states<FinancePeriod>(ctx, PERIOD).sort((a, b) => a.start.localeCompare(b.start));
  const movements = (start: string, end: string) => {
    const byAccount = new Map<string, number>();
    for (const line of postedLines(ctx, { from: start, to: end, ...(projectId ? { projectId } : {}) })) byAccount.set(line.account, (byAccount.get(line.account) ?? 0) + line.debitMinor - line.creditMinor);
    return byAccount;
  };
  const ledgerColumn = (key: string, label: string, start: string, end: string): Column =>
    start < settings.firstYearStart ? { key, label, from: start, to: end, byAccount: null, reason: `Before these books began on ${settings.firstYearStart}.` } : { key, label, from: start, to: end, byAccount: movements(start, end), reason: null };

  // The range before: the same number of whole periods where the range is whole periods, otherwise the same number of days.
  const first = periods.findIndex((period) => period.start === from);
  const last = periods.findIndex((period) => period.end === to);
  let prior: Column;
  if (first >= 0 && last >= first) {
    const count = last - first + 1;
    const before = periods.slice(Math.max(0, first - count), first);
    prior = before.length === count ? ledgerColumn('prior', `Previous ${count === 1 ? 'period' : `${count} periods`}`, before[0]!.start, before.at(-1)!.end) : { key: 'prior', label: `Previous ${count === 1 ? 'period' : `${count} periods`}`, from, to, byAccount: null, reason: `Before these books began on ${settings.firstYearStart}.` };
  } else {
    const span = days(from, to) + 1;
    prior = ledgerColumn('prior', `Previous ${span} days`, financeAddDays(from, -span), financeAddDays(from, -1));
  }
  const ytdStart = yearStart(ctx, to);
  const columns: Column[] = [
    ledgerColumn('current', 'This range', from, to),
    prior,
    ledgerColumn('lastYear', 'Same range last year', financeAddMonths(from, -12), financeAddMonths(to, -12)),
    ledgerColumn('ytd', 'Year to date', ytdStart, to),
  ];
  if (projectId) {
    columns.push({ key: 'budget', label: 'Budget', from, to, byAccount: null, reason: 'A project is measured against its own approved budget on the CVR, not the company budget.' });
  } else {
    const budget = budgetForRange(ctx, from, to);
    if ('reason' in budget) columns.push({ key: 'budget', label: 'Budget', from, to, byAccount: null, reason: budget.reason });
    else {
      // The budget is held in the P&L's sign; the summariser takes debit-positive movements.
      const debitPositive = new Map([...budget.byAccount].map(([code, amount]) => [code, accounts.find((account) => account.code === code)?.type === 'REVENUE' ? -amount : amount]));
      columns.push({ key: 'budget', label: 'Budget', from, to, byAccount: debitPositive, reason: null, note: `Approved budget ${budget.revisions.join(', ')}` });
    }
  }
  const shaped = columns.map((column) => ({ column, pnl: column.byAccount ? pnlFrom(accounts, column.byAccount) : null }));
  const amountOf = (pnl: ReturnType<typeof pnlFrom> | null, code: string) => (pnl ? (pnl.sections.flatMap((section) => section.lines).find((line) => line.code === code)?.amountMinor ?? 0) : null);
  const codes = new Set(shaped.flatMap(({ pnl }) => (pnl ? pnl.sections.flatMap((section) => section.lines.map((line) => line.code)) : [])));
  const rows = accounts
    .filter((account) => codes.has(account.code))
    .map((account) => {
      const values = Object.fromEntries(shaped.map(({ column, pnl }) => [column.key, amountOf(pnl, account.code)]));
      const current = values.current ?? 0;
      const budgeted = values.budget;
      return { code: account.code, name: account.name, group: account.reportGroup, type: account.type, values, varianceToBudgetMinor: budgeted === null || budgeted === undefined ? null : account.type === 'REVENUE' ? current - budgeted : budgeted - current };
    });
  const SUMMARY: Array<[keyof ReturnType<typeof pnlFrom>['summary'], string]> = [
    ['turnoverMinor', 'Turnover'],
    ['costOfSalesMinor', 'Cost of sales'],
    ['grossProfitMinor', 'Gross profit'],
    ['operatingProfitMinor', 'Operating profit'],
    ['profitBeforeTaxMinor', 'Profit before tax'],
    ['profitAfterTaxMinor', 'Profit after tax'],
  ];
  const summary = SUMMARY.map(([key, label]) => ({ key, label, values: Object.fromEntries(shaped.map(({ column, pnl }) => [column.key, pnl ? (pnl.summary[key] as number) : null])) }));
  return {
    basis: basis(ctx, { from, to, ...(projectId ? { projectId } : {}) }),
    columns: columns.map(({ byAccount: _byAccount, ...column }) => column),
    rows,
    summary,
    note: 'Favourable variance is positive: income above budget, or cost below it.',
  };
}

/**
 * What is owed to the company and by it, by how late (§13.4 "AR/AP ageing by
 * due date including overdue notice status"), as at today, with the control
 * account beside it so a difference between the subledger and the ledger is
 * seen, not assumed away.
 */
export function ageing(ctx: EngineContext, input: { side: string }) {
  guardRead(ctx);
  requireSettings(ctx);
  const side = oneOf(input.side, 'side', ['AR', 'AP'] as const);
  const today = nowIso().slice(0, 10);
  const empty = () => Object.fromEntries(AGE_BUCKETS.map((bucket) => [bucket, 0])) as Record<(typeof AGE_BUCKETS)[number], number>;
  /** A foreign-currency item carries what is owed in its currency beside the sterling it is aged in. */
  type Row = { id: string; reference: string; party: string; projectId: string | null; dueDate: string; bucket: (typeof AGE_BUCKETS)[number]; owedMinor: number; notice: string; currency?: string; foreignMinor?: number };
  let items: Row[];
  let controlMinor: number;
  let controlAccounts: string[];
  if (side === 'AR') {
    items = salesLedger(ctx, today).open.map((row) => ({
      id: row.id,
      reference: row.number,
      party: row.customer,
      projectId: row.projectId ?? null,
      dueDate: row.dueDate,
      bucket: ageBucket(row.dueDate, today),
      owedMinor: row.owedMinor,
      ...(row.currency ? { currency: row.currency, foreignMinor: row.foreignOwedMinor ?? 0 } : {}),
      notice: row.lastChase ? `Chased ${row.lastChase.on} by ${String(row.lastChase.method).toLowerCase()}` : row.overdueDays > 0 ? 'Overdue and not chased' : 'Not yet due',
    }));
    controlAccounts = ['1100'];
    controlMinor = accountBalance(ctx, '1100', today);
  } else {
    items = purchaseLedger(ctx, today).creditors.map((row) => ({
      id: row.payableId,
      reference: row.reference,
      party: row.supplier,
      projectId: row.projectId ?? null,
      dueDate: row.dueDate,
      bucket: ageBucket(row.dueDate, today),
      owedMinor: row.balanceMinor,
      ...(row.currency ? { currency: row.currency, foreignMinor: row.foreignMinor ?? 0 } : {}),
      notice: row.notice ? `Payment notice served ${row.notice.servedOn}${row.notice.outcome === 'FAILED' ? ' — delivery failed' : ''}; final date ${row.finalDate}` : `No payment notice on file; final date ${row.finalDate}`,
    }));
    controlAccounts = ['2000', '2010'];
    controlMinor = -(accountBalance(ctx, '2000', today) + accountBalance(ctx, '2010', today));
  }
  const parties = new Map<string, Record<(typeof AGE_BUCKETS)[number], number>>();
  const totals = empty();
  for (const item of items) {
    const row = parties.get(item.party) ?? empty();
    row[item.bucket] += item.owedMinor;
    totals[item.bucket] += item.owedMinor;
    parties.set(item.party, row);
  }
  const ledgerTotal = items.reduce((sum, item) => sum + item.owedMinor, 0);
  return {
    basis: basis(ctx, { side, asOf: today }),
    side,
    asOf: today,
    buckets: AGE_BUCKETS,
    byParty: [...parties.entries()].map(([party, amounts]) => ({ party, amounts, totalMinor: Object.values(amounts).reduce((a, b) => a + b, 0) })).sort((a, b) => b.totalMinor - a.totalMinor),
    items: items.sort((a, b) => a.dueDate.localeCompare(b.dueDate)),
    totals,
    totalMinor: ledgerTotal,
    control: { accounts: controlAccounts, balanceMinor: controlMinor, differenceMinor: controlMinor - ledgerTotal },
  };
}

const CASH_CATEGORIES = [
  'Receipts from customers',
  'Grants and other operating income',
  'Payments to suppliers and subcontractors',
  'Payments to and for employees',
  'Taxes, payroll deductions and pensions',
  'Investing: fixed assets and investments',
  'Financing: loans, leases, interest, directors and shareholders',
  'Group companies',
  'Transfers in transit',
  'Opening balances',
  'Not yet explained (suspense)',
  'Other movements',
] as const;
type CashCategory = (typeof CASH_CATEGORIES)[number];
const OPERATING: readonly CashCategory[] = CASH_CATEGORIES.slice(0, 5);

/** What a line opposite the cash was, for the direct cash flow. */
function cashCategory(account: ReturnType<typeof chart>[number]): CashCategory {
  const code = account.code;
  if (['2230', '2240', '2200', '2210', '1140', '2220', '2250'].includes(code) || account.reportGroup === 'Tax on profit') return 'Taxes, payroll deductions and pensions';
  if (['2245', '2020', '1150', '5000', '6000'].includes(code)) return 'Payments to and for employees';
  if (account.reportGroup === 'Other operating income') return 'Grants and other operating income';
  if (account.control === 'AR' || ['1110', '1120', '1130', '2060'].includes(code) || account.type === 'REVENUE') return 'Receipts from customers';
  if (['1170', '2260'].includes(code)) return 'Group companies';
  if (['1300', '1310', '1320', '1390', '1400', '7020'].includes(code)) return 'Investing: fixed assets and investments';
  if (['2300', '2310', '2320', '3000', '3100', '3200', '3300', '7000'].includes(code)) return 'Financing: loans, leases, interest, directors and shareholders';
  if (code === '1050') return 'Transfers in transit';
  if (code === '3400') return 'Opening balances';
  // Any other equity — a capital contribution reserve the company added — is the owners' money.
  if (account.type === 'EQUITY') return 'Financing: loans, leases, interest, directors and shareholders';
  if (code === '2390') return 'Not yet explained (suspense)';
  if (account.control === 'AP' || ['2030', '2040', '2050', '2070', '1160', '1200'].includes(code) || account.type === 'EXPENSE') return 'Payments to suppliers and subcontractors';
  return 'Other movements';
}

/**
 * The direct cash flow for a range (§13.4): every posted journal that moved
 * cash, each line opposite the cash shown under what it was, reconciled from
 * opening cash to closing cash. A transfer between the company's own cash
 * accounts nets to nothing and is not a flow. Restricted cash is cash at
 * bank, so it is in the reconciliation and shown separately.
 */
export function cashFlow(ctx: EngineContext, input: { from: string; to: string }) {
  guardRead(ctx);
  requireSettings(ctx);
  const from = isoDate(input.from, 'from');
  const to = isoDate(input.to, 'to');
  if (to < from) throw new DomainError('FIELD_INVALID', 'The range ends before it starts', 422, [{ field: 'to', message: 'On or after from' }]);
  const accounts = chart(ctx);
  const byCode = new Map(accounts.map((account) => [account.code, account]));
  const cash = accounts.filter((account) => account.cash);
  const isCash = new Set(cash.map((account) => account.code));
  const balance = (codes: ReturnType<typeof chart>, asOf: string) => codes.reduce((sum, account) => sum + accountBalance(ctx, account.code, asOf), 0);
  const dayBefore = financeAddDays(from, -1);
  const openingMinor = balance(cash, dayBefore);
  const closingMinor = balance(cash, to);
  const restricted = cash.filter((account) => account.restricted);
  const flows = new Map<CashCategory, Map<string, { amountMinor: number; journals: number }>>();
  let journalsCounted = 0;
  for (const journal of postedJournals(ctx)) {
    if (journal.accountingDate < from || journal.accountingDate > to) continue;
    if (!journal.lines.some((line) => isCash.has(line.account))) continue;
    journalsCounted += 1;
    for (const line of journal.lines) {
      if (isCash.has(line.account)) continue;
      const account = byCode.get(line.account);
      if (!account) continue;
      const category = cashCategory(account);
      const byAccount = flows.get(category) ?? new Map<string, { amountMinor: number; journals: number }>();
      const entry = byAccount.get(account.code) ?? { amountMinor: 0, journals: 0 };
      // A credit opposite the cash is money in.
      entry.amountMinor += line.creditMinor - line.debitMinor;
      entry.journals += 1;
      byAccount.set(account.code, entry);
      flows.set(category, byAccount);
    }
  }
  const sections = CASH_CATEGORIES.filter((category) => flows.has(category)).map((category) => {
    const lines = [...flows.get(category)!.entries()].filter(([, entry]) => entry.amountMinor !== 0).map(([code, entry]) => ({ code, name: byCode.get(code)!.name, amountMinor: entry.amountMinor, lines: entry.journals }));
    return { category, operating: OPERATING.includes(category), lines, totalMinor: lines.reduce((sum, line) => sum + line.amountMinor, 0) };
  }).filter((section) => section.lines.length > 0);
  const movementMinor = sections.reduce((sum, section) => sum + section.totalMinor, 0);
  const operatingCashMinor = sections.filter((section) => section.operating).reduce((sum, section) => sum + section.totalMinor, 0);
  const operatingProfitMinor = profitAndLoss(ctx, { from, to }).summary.operatingProfitMinor;
  return {
    basis: basis(ctx, { from, to }),
    from,
    to,
    openingMinor,
    sections,
    movementMinor,
    closingMinor,
    reconciles: openingMinor + movementMinor === closingMinor,
    restricted: { openingMinor: balance(restricted, dayBefore), closingMinor: balance(restricted, to) },
    journalsCounted,
    operatingCashMinor,
    cashConversion:
      operatingProfitMinor > 0
        ? { valueBp: Math.round((operatingCashMinor * 10_000) / operatingProfitMinor), numerator: 'Operating cash flow', denominator: 'Operating profit', reason: null }
        : { valueBp: null, numerator: 'Operating cash flow', denominator: 'Operating profit', reason: 'No operating profit in this range: cash conversion has no denominator.' },
  };
}

// ------------------------------------------------------------------ export

export const EXPORTABLE = ['trial-balance', 'pnl', 'comparative-pnl', 'balance-sheet', 'general-ledger', 'ageing-ar', 'ageing-ap', 'cash-flow'] as const;

/** One CSV field, quoted, with a leading formula character neutralised so a spreadsheet shows it rather than runs it. */
function cell(value: unknown): string {
  if (value === null || value === undefined) return '';
  let textValue = String(value);
  // An amount (−200.00) is a number to the spreadsheet; anything else that opens like a formula is text.
  if (typeof value !== 'number' && !/^-?\d+(\.\d+)?$/.test(textValue) && /^[=+\-@\t\r]/.test(textValue)) textValue = `'${textValue}`;
  return /[",\n\r]/.test(textValue) || textValue !== textValue.trim() ? `"${textValue.replace(/"/g, '""')}"` : textValue;
}
const pounds = (minor: number | null | undefined) => (minor === null || minor === undefined ? '' : (minor / 100).toFixed(2));

/**
 * A report as a CSV file (§13.4): the same figures the screen shows, no
 * column more, headed by what it is — the company, the currency, the range,
 * the posted sequence and hash it was drawn from — and watermarked with who
 * it was prepared for and when.
 */
export function exportReport(
  ctx: EngineContext,
  input: { report: string; from?: string; to?: string; asOf?: string; account?: string; projectId?: string; side?: string },
  preparedFor: { id: string; name: string },
): { contentType: string; filename: string; bytes: Uint8Array; disposition: 'attachment' } {
  guardRead(ctx);
  const report = oneOf(input.report, 'report', EXPORTABLE);
  const need = (value: string | undefined, field: string) => isoDate(value, field);
  let title: string;
  let head: Basis;
  let rows: unknown[][];
  switch (report) {
    case 'trial-balance': {
      const tb = trialBalance(ctx, { asOf: need(input.asOf ?? input.to, 'asOf') });
      title = `Trial balance at ${tb.asOf}`;
      head = tb.basis;
      rows = [['Account', 'Name', 'Type', 'Debit', 'Credit'], ...tb.rows.map((row) => [row.code, row.name, row.type, pounds(row.debitMinor || null), pounds(row.creditMinor || null)]), ['', 'Total', '', pounds(tb.totals.debitMinor), pounds(tb.totals.creditMinor)]];
      break;
    }
    case 'pnl': {
      const pnl = profitAndLoss(ctx, { from: need(input.from, 'from'), to: need(input.to, 'to'), ...(input.projectId ? { projectId: input.projectId } : {}) });
      title = `Profit and loss ${pnl.from} to ${pnl.to}`;
      head = pnl.basis;
      rows = [['Group', 'Account', 'Name', 'Amount'], ...pnl.sections.flatMap((section) => [...section.lines.map((line) => [section.group, line.code, line.name, pounds(line.amountMinor)]), [section.group, '', 'Total', pounds(section.totalMinor)]]), ['', '', 'Gross profit', pounds(pnl.summary.grossProfitMinor)], ['', '', 'Operating profit', pounds(pnl.summary.operatingProfitMinor)], ['', '', 'Profit before tax', pounds(pnl.summary.profitBeforeTaxMinor)], ['', '', 'Profit after tax', pounds(pnl.summary.profitAfterTaxMinor)]];
      break;
    }
    case 'comparative-pnl': {
      const pnl = comparativePnl(ctx, { from: need(input.from, 'from'), to: need(input.to, 'to'), ...(input.projectId ? { projectId: input.projectId } : {}) });
      title = `Profit and loss with comparatives ${input.from} to ${input.to}`;
      head = pnl.basis;
      const keys = pnl.columns.map((column) => column.key);
      rows = [
        ['Group', 'Account', 'Name', ...pnl.columns.map((column) => `${column.label} (${column.from} to ${column.to})${column.reason ? ` — ${column.reason}` : ''}`), 'Variance to budget'],
        ...pnl.rows.map((row) => [row.group, row.code, row.name, ...keys.map((key) => pounds(row.values[key])), pounds(row.varianceToBudgetMinor)]),
        ...pnl.summary.map((line) => ['', '', line.label, ...keys.map((key) => pounds(line.values[key])), '']),
      ];
      break;
    }
    case 'balance-sheet': {
      const sheet = balanceSheet(ctx, { asOf: need(input.asOf ?? input.to, 'asOf') });
      title = `Balance sheet at ${sheet.asOf}`;
      head = sheet.basis;
      const block = (heading: string, sections: ReportSection[]) => sections.flatMap((section) => [...section.lines.map((line) => [heading, section.group, line.code, line.name, pounds(line.amountMinor)]), [heading, section.group, '', 'Total', pounds(section.totalMinor)]]);
      rows = [['Heading', 'Group', 'Account', 'Name', 'Amount'], ...block('Assets', sheet.assets), ...block('Liabilities', sheet.liabilities), ...block('Capital and reserves', sheet.equity), ['Capital and reserves', '', '', 'Profit for the year to date', pounds(sheet.currentYearProfitMinor)], ['', '', '', 'Net assets', pounds(sheet.totals.netAssetsMinor)], ['', '', '', 'Of the cash, restricted', pounds(sheet.restrictedCashMinor)]];
      break;
    }
    case 'general-ledger': {
      const gl = generalLedger(ctx, { account: String(input.account ?? ''), from: need(input.from, 'from'), to: need(input.to, 'to'), ...(input.projectId ? { projectId: input.projectId } : {}) });
      title = `General ledger ${gl.account.code} ${gl.account.name} ${input.from} to ${input.to}`;
      head = gl.basis;
      rows = [['Date', 'Journal', 'Sequence', 'Narrative', 'Project', 'Record', 'Debit', 'Credit', 'Balance'], ['', '', '', 'Brought forward', '', '', '', '', pounds(gl.openingMinor)], ...gl.lines.map((line) => [line.accountingDate, line.journalId, line.sequence, line.narrative, line.projectId ?? '', line.subledger ? `${line.subledger.type} ${line.subledger.id}` : '', pounds(line.debitMinor || null), pounds(line.creditMinor || null), pounds(line.balanceMinor)])];
      break;
    }
    case 'ageing-ar':
    case 'ageing-ap': {
      const aged = ageing(ctx, { side: report === 'ageing-ar' ? 'AR' : 'AP' });
      title = `${aged.side === 'AR' ? 'Debtors' : 'Creditors'} ageing at ${aged.asOf}`;
      head = aged.basis;
      rows = [
        ['Reference', aged.side === 'AR' ? 'Customer' : 'Supplier', 'Due', 'Column', 'Owed', 'Notice'],
        ...aged.items.map((item) => [item.reference, item.party, item.dueDate, item.bucket, pounds(item.owedMinor), item.notice]),
        [],
        ['Party', ...aged.buckets, 'Total'],
        ...aged.byParty.map((row) => [row.party, ...aged.buckets.map((bucket) => pounds(row.amounts[bucket])), pounds(row.totalMinor)]),
        ['Total', ...aged.buckets.map((bucket) => pounds(aged.totals[bucket])), pounds(aged.totalMinor)],
        [`Control account ${aged.control.accounts.join(' + ')}`, ...aged.buckets.map(() => ''), pounds(aged.control.balanceMinor)],
        ['Difference', ...aged.buckets.map(() => ''), pounds(aged.control.differenceMinor)],
      ];
      break;
    }
    case 'cash-flow': {
      const flow = cashFlow(ctx, { from: need(input.from, 'from'), to: need(input.to, 'to') });
      title = `Cash flow ${flow.from} to ${flow.to}`;
      head = flow.basis;
      rows = [['Category', 'Account', 'Name', 'Amount'], ['', '', 'Opening cash', pounds(flow.openingMinor)], ...flow.sections.flatMap((section) => [...section.lines.map((line) => [section.category, line.code, line.name, pounds(line.amountMinor)]), [section.category, '', 'Total', pounds(section.totalMinor)]]), ['', '', 'Movement', pounds(flow.movementMinor)], ['', '', 'Closing cash', pounds(flow.closingMinor)], ['', '', 'Of which restricted at the close', pounds(flow.restricted.closingMinor)]];
      break;
    }
  }
  const header: unknown[][] = [
    [title],
    ['Company', head.legalName, head.companyNumber ?? ''],
    ['Currency', head.currency],
    ['Basis', head.label],
    ['Filters', Object.entries(head.filters).map(([key, value]) => `${key}=${value}`).join('; ')],
    ['Drawn from posted sequence', head.ledgerSequence, head.ledgerHash ?? ''],
    ['Generated', head.generatedAt],
    ['Prepared for', `${preparedFor.name} (${preparedFor.id})`, 'Confidential to the company: not for onward circulation'],
    [],
  ];
  const csv = [...header, ...rows].map((row) => row.map(cell).join(',')).join('\r\n') + '\r\n';
  const stamp = head.generatedAt.slice(0, 10);
  return { contentType: 'text/csv; charset=utf-8', filename: `${report}-${stamp}.csv`, bytes: new TextEncoder().encode(`\uFEFF${csv}`), disposition: 'attachment' };
}
