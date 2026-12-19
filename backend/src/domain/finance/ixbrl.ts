/**
 * The accounts in Inline XBRL, generated from the statutory pack's own figures.
 *
 * Two forms, the two most companies on these books file:
 *
 *   - **Micro-entity accounts under FRS 105** — the balance sheet in the
 *     micro-entity format (Companies Act 2006 s384A; SI 2008/409 Sch 1 as
 *     amended for micro-entities), the statements the Act requires on it, and
 *     the one note a micro-entity gives (average employees). The profit and
 *     loss account is not delivered (s444(1)).
 *   - **Small-company accounts under FRS 102 Section 1A** — the balance sheet
 *     with its sub-totals, either *filleted* (the profit and loss account not
 *     delivered, s444(1)) or *full* (with it), the statements and the average
 *     employees note.
 *
 * Refused, each with its reason: medium and large companies, full FRS 102 and
 * IFRS, audited accounts (they carry the auditor's report), an LLP or a plc,
 * dormant accounts, and any account group or equity account with no line in
 * the statutory format. Nothing is guessed into a line.
 *
 * **What the accounts are made of.** Every figure is the pack's: the balance
 * sheet and profit and loss in its manifest, mapped to the statutory lines by
 * report group (`STATUTORY_GROUPS`). What the books cannot know a director
 * enters, and it is part of the file and so of its hash: the date the board
 * approved the accounts and the director who signs them, how much of the
 * borrowings falls due after more than one year, and — where these books do
 * not hold the prior year — the comparatives from the accounts filed for it.
 *
 * **The taxonomy.** The FRC's 2026 suite (`TAXONOMY`). Companies House accepts
 * the current FRC suite and the two before it; its developer forum announced
 * the 2026 suite as accepted alongside 2022–2025 (xmlforum.companieshouse.gov.uk,
 * "2026 FRC Taxonomies Update"). Entry points follow the FRC's published
 * pattern `https://xbrl.frc.org.uk/FRS-102/<date>/FRS-102-<date>.xsd`
 * (frc.org.uk, "Current UK and Irish digital reporting taxonomies").
 * The element and dimension-member names are written from the FRC taxonomy's
 * documented vocabulary. The taxonomy files themselves could not be fetched
 * where this was built, so the names have not been checked against the schema
 * by a taxonomy-aware validator: the structural validator below checks the
 * document, and Companies House validates every submission (the gateway is the
 * test service unless the operator says otherwise).
 *
 * **Companies House's own rules on the document** (Technical Interface
 * Specification for accounts, v5.7): well-formed XHTML; an XML declaration
 * with no white space before it as the first line; the instance self-contained
 * (no external images or styles); delivered Base64-encoded in the
 * FormSubmission's Document element.
 */
import { createHash } from 'node:crypto';
import { DomainError, NotFoundError } from '../../core/errors.ts';
import { registerEvidence, write, type EngineContext } from '../../engines/context.ts';
import { attr, childElements, parseXml, textOf, type XmlElement } from '../../identity/saml.ts';
import { invalid, isoDate, oneOf, text } from '../commercialrisk/common.ts';
import { entityOf, guard, guardRead, holds, nowIso, personOnly, requireFunction, stateOf, type Person } from './common.ts';
import { balanceSheet, profitAndLoss } from './reports.ts';
import { periods, requireSettings } from './setup.ts';
import { PACK, hashPack, type ArtifactKind, type StatutoryPack } from './pack.ts';

// ------------------------------------------------------------------ taxonomy

export const TAXONOMY = {
  suite: '2026-01-01',
  entryPoints: {
    FRS105: 'https://xbrl.frc.org.uk/FRS-105/2026-01-01/FRS-105-2026-01-01.xsd',
    FRS102: 'https://xbrl.frc.org.uk/FRS-102/2026-01-01/FRS-102-2026-01-01.xsd',
  },
  namespaces: {
    core: 'http://xbrl.frc.org.uk/fr/2026-01-01/core',
    bus: 'http://xbrl.frc.org.uk/cd/2026-01-01/business',
    direp: 'http://xbrl.frc.org.uk/reports/2026-01-01/direp',
  },
  source: 'FRC 2026 UK digital reporting taxonomy suite (published 19 November 2025); accepted by Companies House with the 2022–2025 suites',
} as const;

const NS = {
  xhtml: 'http://www.w3.org/1999/xhtml',
  ix: 'http://www.xbrl.org/2013/inlineXBRL',
  ixt: 'http://www.xbrl.org/inlineXBRL/transformation/2020-02-12',
  xbrli: 'http://www.xbrl.org/2003/instance',
  link: 'http://www.xbrl.org/2003/linkbase',
  xlink: 'http://www.w3.org/1999/xlink',
  iso4217: 'http://www.xbrl.org/2003/iso4217',
  xbrldi: 'http://xbrl.org/2006/xbrldi',
} as const;

/** The scheme Companies House identifies a company by in an XBRL context. */
export const CH_IDENTIFIER_SCHEME = 'http://www.companieshouse.gov.uk/';

// ------------------------------------------------------------- the formats

export const ACCOUNTS_FORMATS = {
  MICRO: 'Micro-entity accounts under FRS 105: balance sheet and notes; the profit and loss account is not delivered',
  SMALL_FILLETED: 'Small-company accounts under FRS 102 Section 1A, filleted: balance sheet and notes; the profit and loss account is not delivered',
  SMALL_FULL: 'Small-company accounts under FRS 102 Section 1A, with the profit and loss account',
} as const;
export type AccountsFormat = keyof typeof ACCOUNTS_FORMATS;

export const COMPARATIVE_SOURCES = {
  BOOKS: 'The prior year as these books hold it (its periods hard-closed)',
  ENTERED: 'Entered from the accounts filed for the prior year',
  FIRST_ACCOUNTS: 'The company’s first accounts: there is no prior year',
} as const;
export type ComparativeSource = keyof typeof COMPARATIVE_SOURCES;

/**
 * Where each report group of the chart falls in the statutory formats. A group
 * not here has no line: its accounts are refused rather than guessed into one.
 */
export const STATUTORY_GROUPS: Record<string, StatKey> = {
  'Tangible fixed assets': 'propertyPlantEquipment',
  Investments: 'investments',
  Inventories: 'stocks',
  'Trade and other receivables': 'debtors',
  'Contract assets': 'debtors',
  'Amounts owed by group undertakings': 'debtors',
  'Cash at bank': 'cash',
  'Restricted cash': 'cash',
  'Trade and other payables': 'creditors',
  Accruals: 'creditors',
  'Contract liabilities': 'creditors',
  'Taxation and social security': 'creditors',
  'Amounts owed to group undertakings': 'creditors',
  'Amounts owed to directors': 'creditors',
  Borrowings: 'creditors',
  Suspense: 'creditors',
  Provisions: 'provisions',
};

/** The profit and loss groups and where they fall. Gains and losses on disposal and exchange are within operating profit in format 1. */
const PNL_GROUPS: Record<string, 'turnover' | 'costOfSales' | 'administrativeExpenses' | 'otherOperatingIncome' | 'interestPayable' | 'tax'> = {
  Turnover: 'turnover',
  'Cost of sales': 'costOfSales',
  'Administrative expenses': 'administrativeExpenses',
  'Other gains and losses': 'administrativeExpenses',
  'Other operating income': 'otherOperatingIncome',
  'Interest payable': 'interestPayable',
  'Tax on profit': 'tax',
};

/** Equity accounts with a statutory line: share capital, and the profit and loss reserve the rest of the starter chart's equity is. */
const SHARE_CAPITAL = '3000';
const RESERVE_ACCOUNTS = new Set(['3100', '3200', '3300', '3400']);

type StatKey = 'propertyPlantEquipment' | 'investments' | 'stocks' | 'debtors' | 'cash' | 'creditors' | 'provisions';

export type StatutoryLines = {
  propertyPlantEquipment: number;
  investments: number;
  fixedAssets: number;
  stocks: number;
  debtors: number;
  cash: number;
  currentAssets: number;
  creditorsWithinOneYear: number;
  netCurrentAssets: number;
  totalAssetsLessCurrentLiabilities: number;
  creditorsAfterOneYear: number;
  provisions: number;
  netAssets: number;
  calledUpShareCapital: number;
  profitAndLossReserve: number;
  equity: number;
  profitAndLoss: {
    turnover: number;
    costOfSales: number;
    grossProfit: number;
    administrativeExpenses: number;
    otherOperatingIncome: number;
    operatingProfit: number;
    interestPayable: number;
    profitBeforeTax: number;
    tax: number;
    profitForYear: number;
  } | null;
  averageEmployees: number;
};

type Section = { group: string; lines: Array<{ code: string; name: string; amountMinor: number }>; totalMinor: number };
type SheetLike = { assets: Section[]; liabilities: Section[]; equity: Section[]; currentYearProfitMinor: number; totals: { netAssetsMinor: number; equityMinor: number } };
type PnlLike = { sections: Section[]; summary: { profitAfterTaxMinor: number } };

/**
 * The statutory lines from a balance sheet and profit and loss as the reports
 * give them. A current-asset line in credit is a creditor (an overdraft) and a
 * creditor in debit is a debtor (VAT repayable): each is presented where it
 * belongs, never netted into the wrong side.
 */
export function statutoryLines(input: { sheet: SheetLike; pnl: PnlLike | null; creditorsAfterOneYearMinor: number; averageEmployees: number; format: AccountsFormat }): StatutoryLines {
  const unmapped = [...input.sheet.assets, ...input.sheet.liabilities].map((section) => section.group).filter((group) => !(group in STATUTORY_GROUPS));
  if (unmapped.length) throw new DomainError('FINANCE_ACCOUNTS_UNMAPPED', `No statutory line for the account group${unmapped.length > 1 ? 's' : ''} ${[...new Set(unmapped)].join(', ')}. Accounts are not generated with a figure guessed into a line.`, 409);
  const sums: Record<StatKey, number> = { propertyPlantEquipment: 0, investments: 0, stocks: 0, debtors: 0, cash: 0, creditors: 0, provisions: 0 };
  let borrowings = 0;
  for (const section of input.sheet.assets) {
    const key = STATUTORY_GROUPS[section.group]!;
    for (const line of section.lines) {
      if ((key === 'debtors' || key === 'cash') && line.amountMinor < 0) sums.creditors += -line.amountMinor;
      else sums[key] += line.amountMinor;
    }
  }
  for (const section of input.sheet.liabilities) {
    const key = STATUTORY_GROUPS[section.group]!;
    for (const line of section.lines) {
      if (key === 'creditors' && line.amountMinor < 0) sums.debtors += -line.amountMinor;
      else sums[key] += line.amountMinor;
      if (section.group === 'Borrowings' && line.amountMinor > 0) borrowings += line.amountMinor;
    }
  }
  const after = input.creditorsAfterOneYearMinor;
  if (!Number.isSafeInteger(after) || after < 0) invalid('creditorsAfterOneYearMinor', 'Whole pence, nil or more');
  if (after > borrowings) invalid('creditorsAfterOneYearMinor', `At most the borrowings at the year end (${(borrowings / 100).toFixed(2)})`);
  const shareCapital = input.sheet.equity.flatMap((section) => section.lines).filter((line) => line.code === SHARE_CAPITAL).reduce((sum, line) => sum + line.amountMinor, 0);
  const otherEquity = input.sheet.equity.flatMap((section) => section.lines).filter((line) => line.code !== SHARE_CAPITAL);
  if (input.format !== 'MICRO') {
    const strange = otherEquity.filter((line) => !RESERVE_ACCOUNTS.has(line.code));
    if (strange.length) throw new DomainError('FINANCE_ACCOUNTS_UNMAPPED', `No statutory line for the equity account${strange.length > 1 ? 's' : ''} ${strange.map((line) => `${line.code} ${line.name}`).join(', ')}: a share premium or revaluation reserve is shown on its own line, which these accounts do not generate.`, 409);
  }
  const reserve = otherEquity.reduce((sum, line) => sum + line.amountMinor, 0) + input.sheet.currentYearProfitMinor;
  const fixedAssets = sums.propertyPlantEquipment + sums.investments;
  const currentAssets = sums.stocks + sums.debtors + sums.cash;
  const creditorsWithinOneYear = sums.creditors - after;
  const netCurrentAssets = currentAssets - creditorsWithinOneYear;
  const totalAssetsLessCurrentLiabilities = fixedAssets + netCurrentAssets;
  const netAssets = totalAssetsLessCurrentLiabilities - after - sums.provisions;
  const equity = shareCapital + reserve;
  if (netAssets !== input.sheet.totals.netAssetsMinor || equity !== input.sheet.totals.equityMinor || netAssets !== equity) {
    throw new DomainError('FINANCE_ACCOUNTS_UNBALANCED', `The statutory balance sheet does not agree with the books (net assets ${netAssets}, equity ${equity}, books ${input.sheet.totals.netAssetsMinor}). Nothing is generated.`, 409);
  }
  let profitAndLoss: StatutoryLines['profitAndLoss'] = null;
  if (input.pnl) {
    const strange = input.pnl.sections.filter((section) => !(section.group in PNL_GROUPS));
    if (strange.length) throw new DomainError('FINANCE_ACCOUNTS_UNMAPPED', `No line in profit and loss format 1 for ${strange.map((section) => section.group).join(', ')}.`, 409);
    const total = (key: (typeof PNL_GROUPS)[string]) => input.pnl!.sections.filter((section) => PNL_GROUPS[section.group] === key).reduce((sum, section) => sum + section.totalMinor, 0);
    const turnover = total('turnover');
    const costOfSales = total('costOfSales');
    const administrativeExpenses = total('administrativeExpenses');
    const otherOperatingIncome = total('otherOperatingIncome');
    const interestPayable = total('interestPayable');
    const tax = total('tax');
    const grossProfit = turnover - costOfSales;
    const operatingProfit = grossProfit - administrativeExpenses + otherOperatingIncome;
    const profitBeforeTax = operatingProfit - interestPayable;
    const profitForYear = profitBeforeTax - tax;
    if (profitForYear !== input.pnl.summary.profitAfterTaxMinor) throw new DomainError('FINANCE_ACCOUNTS_UNBALANCED', 'The statutory profit and loss does not agree with the books. Nothing is generated.', 409);
    profitAndLoss = { turnover, costOfSales, grossProfit, administrativeExpenses, otherOperatingIncome, operatingProfit, interestPayable, profitBeforeTax, tax, profitForYear };
  }
  return {
    ...sums,
    fixedAssets,
    currentAssets,
    creditorsWithinOneYear,
    netCurrentAssets,
    totalAssetsLessCurrentLiabilities,
    creditorsAfterOneYear: after,
    netAssets,
    calledUpShareCapital: shareCapital,
    profitAndLossReserve: reserve,
    equity,
    profitAndLoss,
    averageEmployees: input.averageEmployees,
  };
}

/** The lines a person enters for a prior year these books do not hold, by format. */
const ENTERED_BALANCE_KEYS = {
  MICRO: ['fixedAssets', 'currentAssets', 'creditorsWithinOneYear', 'creditorsAfterOneYear', 'provisions', 'equity'],
  SMALL: ['propertyPlantEquipment', 'investments', 'stocks', 'debtors', 'cash', 'creditorsWithinOneYear', 'creditorsAfterOneYear', 'provisions', 'calledUpShareCapital', 'profitAndLossReserve'],
} as const;
const ENTERED_PNL_KEYS = ['turnover', 'costOfSales', 'administrativeExpenses', 'otherOperatingIncome', 'interestPayable', 'tax'] as const;

/** Read "line | amount" rows for a prior year, in pounds and pence. */
export function parseEnteredLines(raw: string, format: AccountsFormat): Record<string, number> {
  const wanted: readonly string[] = [...(format === 'MICRO' ? ENTERED_BALANCE_KEYS.MICRO : ENTERED_BALANCE_KEYS.SMALL), ...(format === 'SMALL_FULL' ? ENTERED_PNL_KEYS : [])];
  const out: Record<string, number> = {};
  for (const [index, row] of raw.split('\n').map((entry) => entry.trim()).filter(Boolean).entries()) {
    const match = /^([A-Za-z]+)\s*\|\s*(-?\d+(?:\.\d{1,2})?)$/.exec(row);
    if (!match) invalid('priorLines', `Row ${index + 1}: "line | amount", for example "debtors | 1234.56"`);
    const key = match[1]!;
    if (!wanted.includes(key)) invalid('priorLines', `Row ${index + 1}: ${key} is not a line of this format. The lines are: ${wanted.join(', ')}`);
    if (key in out) invalid('priorLines', `Row ${index + 1}: ${key} twice`);
    out[key] = Math.round(Number(match[2]) * 100);
  }
  const missing = wanted.filter((key) => !(key in out));
  if (missing.length) invalid('priorLines', `Missing: ${missing.join(', ')}`);
  return out;
}

/** Complete and check prior-year lines a person entered: every sub-total is derived, and the balance sheet must balance. */
function enteredStatutory(entered: Record<string, number>, format: AccountsFormat, averageEmployees: number): StatutoryLines {
  const get = (key: string) => entered[key] ?? 0;
  const micro = format === 'MICRO';
  const fixedAssets = micro ? get('fixedAssets') : get('propertyPlantEquipment') + get('investments');
  const currentAssets = micro ? get('currentAssets') : get('stocks') + get('debtors') + get('cash');
  const netCurrentAssets = currentAssets - get('creditorsWithinOneYear');
  const totalAssetsLessCurrentLiabilities = fixedAssets + netCurrentAssets;
  const netAssets = totalAssetsLessCurrentLiabilities - get('creditorsAfterOneYear') - get('provisions');
  const equity = micro ? get('equity') : get('calledUpShareCapital') + get('profitAndLossReserve');
  if (netAssets !== equity) invalid('priorLines', `The prior year does not balance: net assets ${(netAssets / 100).toFixed(2)}, capital and reserves ${(equity / 100).toFixed(2)}`);
  let profitAndLoss: StatutoryLines['profitAndLoss'] = null;
  if (format === 'SMALL_FULL') {
    const grossProfit = get('turnover') - get('costOfSales');
    const operatingProfit = grossProfit - get('administrativeExpenses') + get('otherOperatingIncome');
    const profitBeforeTax = operatingProfit - get('interestPayable');
    profitAndLoss = { turnover: get('turnover'), costOfSales: get('costOfSales'), grossProfit, administrativeExpenses: get('administrativeExpenses'), otherOperatingIncome: get('otherOperatingIncome'), operatingProfit, interestPayable: get('interestPayable'), profitBeforeTax, tax: get('tax'), profitForYear: profitBeforeTax - get('tax') };
  }
  return {
    propertyPlantEquipment: get('propertyPlantEquipment'),
    investments: get('investments'),
    fixedAssets,
    stocks: get('stocks'),
    debtors: get('debtors'),
    cash: get('cash'),
    currentAssets,
    creditorsWithinOneYear: get('creditorsWithinOneYear'),
    netCurrentAssets,
    totalAssetsLessCurrentLiabilities,
    creditorsAfterOneYear: get('creditorsAfterOneYear'),
    provisions: get('provisions'),
    netAssets,
    calledUpShareCapital: get('calledUpShareCapital'),
    profitAndLossReserve: get('profitAndLossReserve'),
    equity,
    profitAndLoss,
    averageEmployees,
  };
}

// --------------------------------------------------------------- the document

export type AccountsDocumentInput = {
  format: AccountsFormat;
  companyName: string;
  companyNumber: string;
  periodStart: string;
  periodEnd: string;
  priorPeriod: { start: string; end: string } | null;
  current: StatutoryLines;
  prior: StatutoryLines | null;
  approvedOn: string;
  signingDirector: string;
  amended: { originalDeliveredOn: string; originalReference: string; reason: string } | null;
};

const escapeXml = (value: string) => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
/** 2026-03-31 → 31 March 2026, the form `ixt:date-day-monthname-year-en` reads. */
export const longDate = (iso: string) => `${Number(iso.slice(8, 10))} ${MONTHS[Number(iso.slice(5, 7)) - 1]} ${iso.slice(0, 4)}`;
const pounds = (minor: number) => (Math.abs(minor) / 100).toLocaleString('en-GB', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** The facts each format must carry before anything is filed. */
export const REQUIRED_FACTS: Record<AccountsFormat, string[]> = {
  MICRO: ['bus:EntityCurrentLegalOrRegisteredName', 'bus:UKCompaniesHouseRegisteredNumber', 'bus:StartDateForPeriodCoveredByReport', 'bus:EndDateForPeriodCoveredByReport', 'bus:BalanceSheetDate', 'bus:EntityDormantTruefalse', 'bus:AccountsStatusAuditedOrUnaudited', 'bus:AccountingStandardsApplied', 'bus:NameEntityOfficer', 'core:DateAuthorisationFinancialStatementsForIssue', 'core:DirectorSigningFinancialStatements', 'core:FixedAssets', 'core:CurrentAssets', 'core:Creditors', 'core:NetCurrentAssetsLiabilities', 'core:TotalAssetsLessCurrentLiabilities', 'core:NetAssetsLiabilities', 'core:Equity', 'core:AverageNumberEmployeesDuringPeriod', 'direp:StatementThatCompanyEntitledToExemptionFromAuditUnderSection477CompaniesAct2006RelatingToSmallCompanies', 'direp:StatementThatMembersHaveNotRequiredCompanyToObtainAnAudit', 'direp:StatementThatDirectorsAcknowledgeTheirResponsibilitiesUnderCompaniesAct', 'direp:StatementThatAccountsHaveBeenPreparedInAccordanceWithProvisionsSmallCompaniesRegime'],
  SMALL_FILLETED: [],
  SMALL_FULL: [],
};
REQUIRED_FACTS.SMALL_FILLETED = [...REQUIRED_FACTS.MICRO, 'core:Debtors', 'core:CashBankOnHand', 'core:CalledUpShareCapital', 'core:RetainedEarningsAccumulatedLosses'];
REQUIRED_FACTS.SMALL_FULL = [...REQUIRED_FACTS.SMALL_FILLETED, 'core:TurnoverRevenue', 'core:GrossProfitLoss', 'core:OperatingProfitLoss', 'core:ProfitLossOnOrdinaryActivitiesBeforeTax', 'core:ProfitLoss'];

/**
 * The XHTML document. Every figure is tagged where it is shown; the facts a
 * reader does not see (the dimensional status facts) are in `ix:hidden`.
 */
export function accountsDocument(input: AccountsDocumentInput): string {
  const micro = input.format === 'MICRO';
  const withPnl = input.format === 'SMALL_FULL';
  const hasPrior = Boolean(input.prior && input.priorPeriod);
  const id = `<xbrli:identifier scheme="${CH_IDENTIFIER_SCHEME}">${escapeXml(input.companyNumber)}</xbrli:identifier>`;
  const contexts: string[] = [];
  const context = (cid: string, period: string, member?: { dimension: string; value: string }) =>
    contexts.push(`<xbrli:context id="${cid}"><xbrli:entity>${id}${member ? `<xbrli:segment><xbrldi:explicitMember dimension="${member.dimension}">${member.value}</xbrldi:explicitMember></xbrli:segment>` : ''}</xbrli:entity><xbrli:period>${period}</xbrli:period></xbrli:context>`);
  const duration = (start: string, end: string) => `<xbrli:startDate>${start}</xbrli:startDate><xbrli:endDate>${end}</xbrli:endDate>`;
  const instant = (date: string) => `<xbrli:instant>${date}</xbrli:instant>`;
  context('cy', duration(input.periodStart, input.periodEnd));
  context('cyi', instant(input.periodEnd));
  context('cyi-within', instant(input.periodEnd), { dimension: 'core:MaturitiesOrExpirationPeriodsDimension', value: 'core:WithinOneYear' });
  context('cyi-after', instant(input.periodEnd), { dimension: 'core:MaturitiesOrExpirationPeriodsDimension', value: 'core:AfterOneYear' });
  context('cy-director', duration(input.periodStart, input.periodEnd), { dimension: 'bus:EntityOfficersDimension', value: 'bus:Director1' });
  context('cy-status', duration(input.periodStart, input.periodEnd), { dimension: 'bus:AccountsStatusDimension', value: 'bus:AuditExempt-NoAccountantsReport' });
  context('cy-standards', duration(input.periodStart, input.periodEnd), { dimension: 'bus:AccountingStandardsDimension', value: micro ? 'bus:Micro-entities' : 'bus:SmallEntities' });
  context('cy-type', duration(input.periodStart, input.periodEnd), { dimension: 'bus:AccountsTypeDimension', value: 'bus:FullAccounts' });
  context('cy-legal', duration(input.periodStart, input.periodEnd), { dimension: 'bus:LegalFormEntityDimension', value: 'bus:PrivateLimitedCompanyLtd' });
  if (hasPrior) {
    context('py', duration(input.priorPeriod!.start, input.priorPeriod!.end));
    context('pyi', instant(input.priorPeriod!.end));
    context('pyi-within', instant(input.priorPeriod!.end), { dimension: 'core:MaturitiesOrExpirationPeriodsDimension', value: 'core:WithinOneYear' });
    context('pyi-after', instant(input.priorPeriod!.end), { dimension: 'core:MaturitiesOrExpirationPeriodsDimension', value: 'core:AfterOneYear' });
  }
  const units = '<xbrli:unit id="GBP"><xbrli:measure>iso4217:GBP</xbrli:measure></xbrli:unit><xbrli:unit id="pure"><xbrli:measure>xbrli:pure</xbrli:measure></xbrli:unit>';

  const money = (name: string, contextRef: string, minor: number) =>
    `<ix:nonFraction name="${name}" contextRef="${contextRef}" unitRef="GBP" decimals="2" scale="0" format="ixt:num-dot-decimal"${minor < 0 ? ' sign="-"' : ''}>${pounds(minor)}</ix:nonFraction>`;
  /** A figure shown in brackets when negative; the bracket is outside the tag, the sign is on it. */
  const shown = (name: string, contextRef: string, minor: number) => (minor < 0 ? `(${money(name, contextRef, minor)})` : money(name, contextRef, minor));
  const words = (name: string, contextRef: string, value: string, format?: string) => `<ix:nonNumeric name="${name}" contextRef="${contextRef}"${format ? ` format="${format}"` : ''}>${escapeXml(value)}</ix:nonNumeric>`;
  const dateFact = (name: string, contextRef: string, iso: string) => words(name, contextRef, longDate(iso), 'ixt:date-day-monthname-year-en');

  type Row = { label: string; name?: string; key: (lines: StatutoryLines) => number; context: 'i' | 'i-within' | 'i-after' | 'd'; strong?: boolean; expense?: boolean };
  const row = (r: Row) => {
    const cell = (lines: StatutoryLines | null, prefix: 'cy' | 'py') => {
      if (!lines) return '<td class="n"></td>';
      const value = r.key(lines);
      const ctx = `${prefix}${r.context === 'd' ? '' : r.context}`;
      if (!r.name) return `<td class="n">${value < 0 ? `(${pounds(value)})` : pounds(value)}</td>`;
      // An expense is a positive fact shown in brackets, as format 1 presents it.
      return `<td class="n">${r.expense ? `(${money(r.name, ctx, value)})` : shown(r.name, ctx, value)}</td>`;
    };
    return `<tr${r.strong ? ' class="total"' : ''}><td>${escapeXml(r.label)}</td>${cell(input.current, 'cy')}${hasPrior ? cell(input.prior, 'py') : ''}</tr>`;
  };
  const head = `<tr><th></th><th class="n">${input.periodEnd.slice(0, 4)}<br/>£</th>${hasPrior ? `<th class="n">${input.priorPeriod!.end.slice(0, 4)}<br/>£</th>` : ''}</tr>`;

  const balanceRows: Row[] = micro
    ? [
        { label: 'Fixed assets', name: 'core:FixedAssets', key: (l) => l.fixedAssets, context: 'i' },
        { label: 'Current assets', name: 'core:CurrentAssets', key: (l) => l.currentAssets, context: 'i' },
        { label: 'Creditors: amounts falling due within one year', name: 'core:Creditors', key: (l) => l.creditorsWithinOneYear, context: 'i-within' },
        { label: 'Net current assets (liabilities)', name: 'core:NetCurrentAssetsLiabilities', key: (l) => l.netCurrentAssets, context: 'i', strong: true },
        { label: 'Total assets less current liabilities', name: 'core:TotalAssetsLessCurrentLiabilities', key: (l) => l.totalAssetsLessCurrentLiabilities, context: 'i', strong: true },
        { label: 'Creditors: amounts falling due after more than one year', name: 'core:Creditors', key: (l) => l.creditorsAfterOneYear, context: 'i-after' },
        { label: 'Provisions for liabilities', name: 'core:ProvisionsForLiabilitiesBalanceSheetSubtotal', key: (l) => l.provisions, context: 'i' },
        { label: 'Net assets (liabilities)', name: 'core:NetAssetsLiabilities', key: (l) => l.netAssets, context: 'i', strong: true },
        { label: 'Capital and reserves', name: 'core:Equity', key: (l) => l.equity, context: 'i', strong: true },
      ]
    : [
        { label: 'Tangible fixed assets', name: 'core:PropertyPlantEquipment', key: (l) => l.propertyPlantEquipment, context: 'i' },
        { label: 'Investments', name: 'core:InvestmentsFixedAssets', key: (l) => l.investments, context: 'i' },
        { label: 'Fixed assets', name: 'core:FixedAssets', key: (l) => l.fixedAssets, context: 'i', strong: true },
        { label: 'Stocks', name: 'core:TotalInventories', key: (l) => l.stocks, context: 'i' },
        { label: 'Debtors', name: 'core:Debtors', key: (l) => l.debtors, context: 'i' },
        { label: 'Cash at bank and in hand', name: 'core:CashBankOnHand', key: (l) => l.cash, context: 'i' },
        { label: 'Current assets', name: 'core:CurrentAssets', key: (l) => l.currentAssets, context: 'i', strong: true },
        { label: 'Creditors: amounts falling due within one year', name: 'core:Creditors', key: (l) => l.creditorsWithinOneYear, context: 'i-within' },
        { label: 'Net current assets (liabilities)', name: 'core:NetCurrentAssetsLiabilities', key: (l) => l.netCurrentAssets, context: 'i', strong: true },
        { label: 'Total assets less current liabilities', name: 'core:TotalAssetsLessCurrentLiabilities', key: (l) => l.totalAssetsLessCurrentLiabilities, context: 'i', strong: true },
        { label: 'Creditors: amounts falling due after more than one year', name: 'core:Creditors', key: (l) => l.creditorsAfterOneYear, context: 'i-after' },
        { label: 'Provisions for liabilities', name: 'core:ProvisionsForLiabilitiesBalanceSheetSubtotal', key: (l) => l.provisions, context: 'i' },
        { label: 'Net assets (liabilities)', name: 'core:NetAssetsLiabilities', key: (l) => l.netAssets, context: 'i', strong: true },
        { label: 'Called up share capital', name: 'core:CalledUpShareCapital', key: (l) => l.calledUpShareCapital, context: 'i' },
        { label: 'Profit and loss account', name: 'core:RetainedEarningsAccumulatedLosses', key: (l) => l.profitAndLossReserve, context: 'i' },
        { label: 'Shareholders’ funds', name: 'core:Equity', key: (l) => l.equity, context: 'i', strong: true },
      ];
  const pnlRows: Row[] = [
    { label: 'Turnover', name: 'core:TurnoverRevenue', key: (l) => l.profitAndLoss!.turnover, context: 'd' },
    { label: 'Cost of sales', name: 'core:CostSales', key: (l) => l.profitAndLoss!.costOfSales, context: 'd', expense: true },
    { label: 'Gross profit (loss)', name: 'core:GrossProfitLoss', key: (l) => l.profitAndLoss!.grossProfit, context: 'd', strong: true },
    { label: 'Administrative expenses', name: 'core:AdministrativeExpenses', key: (l) => l.profitAndLoss!.administrativeExpenses, context: 'd', expense: true },
    { label: 'Other operating income', name: 'core:OtherOperatingIncomeFormat1', key: (l) => l.profitAndLoss!.otherOperatingIncome, context: 'd' },
    { label: 'Operating profit (loss)', name: 'core:OperatingProfitLoss', key: (l) => l.profitAndLoss!.operatingProfit, context: 'd', strong: true },
    { label: 'Interest payable and similar expenses', name: 'core:InterestPayableSimilarChargesFinanceCosts', key: (l) => l.profitAndLoss!.interestPayable, context: 'd', expense: true },
    { label: 'Profit (loss) before tax', name: 'core:ProfitLossOnOrdinaryActivitiesBeforeTax', key: (l) => l.profitAndLoss!.profitBeforeTax, context: 'd', strong: true },
    { label: 'Tax on profit (loss)', name: 'core:TaxTaxCreditOnProfitOrLossOnOrdinaryActivities', key: (l) => l.profitAndLoss!.tax, context: 'd', expense: true },
    { label: 'Profit (loss) for the financial year', name: 'core:ProfitLoss', key: (l) => l.profitAndLoss!.profitForYear, context: 'd', strong: true },
  ];
  const employees = (lines: StatutoryLines, contextRef: string) => `<ix:nonFraction name="core:AverageNumberEmployeesDuringPeriod" contextRef="${contextRef}" unitRef="pure" decimals="0" scale="0" format="ixt:num-dot-decimal">${lines.averageEmployees}</ix:nonFraction>`;

  const hidden = [
    words('bus:EntityDormantTruefalse', 'cy', 'false'),
    '<ix:nonNumeric name="bus:AccountsStatusAuditedOrUnaudited" contextRef="cy-status"></ix:nonNumeric>',
    '<ix:nonNumeric name="bus:AccountingStandardsApplied" contextRef="cy-standards"></ix:nonNumeric>',
    '<ix:nonNumeric name="bus:AccountsTypeFullOrAbbreviated" contextRef="cy-type"></ix:nonNumeric>',
    '<ix:nonNumeric name="bus:LegalFormEntity" contextRef="cy-legal"></ix:nonNumeric>',
    '<ix:nonNumeric name="core:DirectorSigningFinancialStatements" contextRef="cy-director"></ix:nonNumeric>',
    dateFact('bus:StartDateForPeriodCoveredByReport', 'cy', input.periodStart),
    dateFact('bus:EndDateForPeriodCoveredByReport', 'cy', input.periodEnd),
  ];

  const statements = [
    words('direp:StatementThatCompanyEntitledToExemptionFromAuditUnderSection477CompaniesAct2006RelatingToSmallCompanies', 'cy', `For the year ending ${longDate(input.periodEnd)} the company was entitled to exemption from audit under section 477 of the Companies Act 2006 relating to small companies.`),
    words('direp:StatementThatMembersHaveNotRequiredCompanyToObtainAnAudit', 'cy', 'The members have not required the company to obtain an audit in accordance with section 476 of the Companies Act 2006.'),
    words('direp:StatementThatDirectorsAcknowledgeTheirResponsibilitiesUnderCompaniesAct', 'cy', 'The directors acknowledge their responsibilities for complying with the requirements of the Companies Act 2006 with respect to accounting records and the preparation of accounts.'),
    words(
      'direp:StatementThatAccountsHaveBeenPreparedInAccordanceWithProvisionsSmallCompaniesRegime',
      'cy',
      micro ? 'These accounts have been prepared in accordance with the micro-entity provisions and delivered in accordance with the provisions applicable to companies subject to the small companies regime.' : 'These accounts have been prepared and delivered in accordance with the provisions applicable to companies subject to the small companies regime.',
    ),
  ];
  const notDelivered = withPnl ? '' : '<p>The company has elected not to deliver the profit and loss account to the registrar, as section 444(1) of the Companies Act 2006 permits.</p>';

  const amended = input.amended
    ? `<div class="amended"><h2>Amended accounts</h2><p>These accounts replace the original accounts for the year ended ${escapeXml(longDate(input.periodEnd))}, delivered to the registrar on ${escapeXml(longDate(input.amended.originalDeliveredOn))} (reference ${escapeXml(input.amended.originalReference)}), and are now the statutory accounts of the company for that year. They have been prepared as at the date of the original accounts and not as at the date of revision, and accordingly do not deal with events between those dates.</p><p>The respects in which the original accounts are amended, and why: ${escapeXml(input.amended.reason)}</p></div>`
    : '';

  const title = `${input.companyName} — ${input.amended ? 'amended ' : ''}accounts for the year ended ${longDate(input.periodEnd)}`;
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<html xmlns="${NS.xhtml}" xmlns:ix="${NS.ix}" xmlns:ixt="${NS.ixt}" xmlns:xbrli="${NS.xbrli}" xmlns:link="${NS.link}" xmlns:xlink="${NS.xlink}" xmlns:iso4217="${NS.iso4217}" xmlns:xbrldi="${NS.xbrldi}" xmlns:core="${TAXONOMY.namespaces.core}" xmlns:bus="${TAXONOMY.namespaces.bus}" xmlns:direp="${TAXONOMY.namespaces.direp}" xml:lang="en">`,
    `<head><meta http-equiv="Content-Type" content="text/html; charset=UTF-8"/><title>${escapeXml(title)}</title>`,
    '<style type="text/css">body{font-family:Arial,Helvetica,sans-serif;margin:2em auto;max-width:46em;color:#000;background:#fff}table{border-collapse:collapse;width:100%}td,th{padding:.25em .5em;vertical-align:top}.n{text-align:right;white-space:nowrap}tr.total td{font-weight:bold;border-top:1px solid #000}.amended{border:2px solid #000;padding:.5em 1em;margin:1em 0}</style></head>',
    '<body>',
    `<div style="display:none"><ix:header><ix:hidden>${hidden.join('')}</ix:hidden><ix:references><link:schemaRef xlink:type="simple" xlink:href="${micro ? TAXONOMY.entryPoints.FRS105 : TAXONOMY.entryPoints.FRS102}"/></ix:references><ix:resources>${contexts.join('')}${units}</ix:resources></ix:header></div>`,
    `<h1>${words('bus:EntityCurrentLegalOrRegisteredName', 'cy', input.companyName)}</h1>`,
    `<p>Company registration number ${words('bus:UKCompaniesHouseRegisteredNumber', 'cy', input.companyNumber)}</p>`,
    `<p>${input.amended ? 'Amended ' : ''}${micro ? 'Micro-entity accounts' : 'Unaudited financial statements'} for the year ended ${dateFact('bus:BalanceSheetDate', 'cy', input.periodEnd)}</p>`,
    amended,
    withPnl ? `<h2>Profit and loss account</h2><table>${head}${pnlRows.map(row).join('')}</table>` : '',
    `<h2>Balance sheet as at ${escapeXml(longDate(input.periodEnd))}</h2><table>${head}${balanceRows.map(row).join('')}</table>`,
    '<div class="statements">',
    statements.map((entry) => `<p>${entry}</p>`).join(''),
    notDelivered,
    `<p>The financial statements were approved by the board of directors on ${dateFact('core:DateAuthorisationFinancialStatementsForIssue', 'cy', input.approvedOn)} and signed on its behalf by</p>`,
    `<p>${words('bus:NameEntityOfficer', 'cy-director', input.signingDirector)}, Director</p>`,
    '</div>',
    '<h2>Notes to the financial statements</h2>',
    `<p>The average number of persons employed by the company during the year was ${employees(input.current, 'cy')}${hasPrior ? ` (${input.priorPeriod!.end.slice(0, 4)}: ${employees(input.prior!, 'py')})` : ''}.</p>`,
    micro ? '' : '<p>These financial statements have been prepared in accordance with Section 1A of FRS 102, The Financial Reporting Standard applicable in the UK and Republic of Ireland.</p>',
    '</body>',
    '</html>',
  ].join('\n');
}

// --------------------------------------------------------------- validation

export type IxbrlCheck = { valid: boolean; problems: string[]; facts: number; contexts: number; units: number; schemaRef: string | null };

/**
 * The structural check run on every generated document before it is kept, and
 * again before it is filed: the declaration Companies House requires first,
 * well-formed XHTML, a schema reference, every fact's context and unit
 * resolving, the company identified the same way in every context, no fact
 * given two different values, and the format's required facts present.
 */
export function validateIxbrl(xml: string, expect: { format: AccountsFormat; companyNumber: string } | { required: readonly string[]; companyNumber: string }): IxbrlCheck {
  const problems: string[] = [];
  if (!xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>')) problems.push('The XML declaration is not the first thing in the document (Companies House requires it, with no white space before it).');
  let root: XmlElement;
  try {
    root = parseXml(xml, { maxChars: 5_000_000, maxNodes: 200_000 });
  } catch (error) {
    return { valid: false, problems: [...problems, `Not well-formed XML: ${(error as Error).message.replace(/^The sign-in response could not be read: /, '')}`], facts: 0, contexts: 0, units: 0, schemaRef: null };
  }
  if (root.local !== 'html' || root.ns !== NS.xhtml) problems.push('The document element is not an XHTML html element.');
  const all: XmlElement[] = [];
  const walk = (element: XmlElement) => {
    all.push(element);
    for (const child of childElements(element)) walk(child);
  };
  walk(root);
  const declared = new Map<string, string>();
  for (const element of all) for (const [prefix, uri] of element.decls) if (!declared.has(prefix)) declared.set(prefix, uri);
  const headers = all.filter((element) => element.ns === NS.ix && element.local === 'header');
  if (headers.length !== 1) problems.push(`There must be one ix:header; there are ${headers.length}.`);
  const schemaRefs = all.filter((element) => element.ns === NS.link && element.local === 'schemaRef');
  const schemaRef = schemaRefs[0] ? attr(schemaRefs[0], 'href', NS.xlink) ?? null : null;
  if (!schemaRef) problems.push('No link:schemaRef to a taxonomy entry point.');
  const contexts = new Map<string, XmlElement>();
  for (const element of all.filter((entry) => entry.ns === NS.xbrli && entry.local === 'context')) {
    const cid = attr(element, 'id');
    if (!cid) problems.push('A context has no id.');
    else if (contexts.has(cid)) problems.push(`Context ${cid} is defined twice.`);
    else contexts.set(cid, element);
    const identifier = all.find((entry) => entry.ns === NS.xbrli && entry.local === 'identifier' && entry.parent?.parent === element);
    if (!identifier || attr(identifier, 'scheme') !== CH_IDENTIFIER_SCHEME || textOf(identifier).trim() !== expect.companyNumber) problems.push(`Context ${cid ?? '?'} does not identify company ${expect.companyNumber} by the Companies House scheme.`);
  }
  const units = new Set(all.filter((entry) => entry.ns === NS.xbrli && entry.local === 'unit').map((entry) => attr(entry, 'id') ?? ''));
  const facts = all.filter((entry) => entry.ns === NS.ix && (entry.local === 'nonFraction' || entry.local === 'nonNumeric'));
  const seen = new Map<string, string>();
  const names = new Set<string>();
  for (const fact of facts) {
    const name = attr(fact, 'name') ?? '';
    const contextRef = attr(fact, 'contextRef') ?? '';
    const [prefix] = name.split(':');
    if (!name.includes(':') || !declared.has(prefix!)) problems.push(`Fact ${name || '(unnamed)'} has no declared namespace.`);
    if (!contexts.has(contextRef)) problems.push(`Fact ${name} refers to context ${contextRef}, which is not defined.`);
    let value = textOf(fact).trim();
    if (fact.local === 'nonFraction') {
      const unitRef = attr(fact, 'unitRef') ?? '';
      if (!units.has(unitRef)) problems.push(`Fact ${name} refers to unit ${unitRef}, which is not defined.`);
      if (attr(fact, 'decimals') === undefined) problems.push(`Fact ${name} has no decimals.`);
      if (!/^\d{1,3}(,\d{3})*(\.\d+)?$|^\d+(\.\d+)?$/.test(value)) problems.push(`Fact ${name} in ${contextRef} is not a number in the format it declares ("${value}").`);
      value = `${attr(fact, 'sign') === '-' ? '-' : ''}${value.replace(/,/g, '')}|${unitRef}`;
    }
    names.add(name);
    const key = `${name}|${contextRef}`;
    if (seen.has(key) && seen.get(key) !== value) problems.push(`Fact ${name} in ${contextRef} is given two different values.`);
    seen.set(key, value);
  }
  for (const required of 'format' in expect ? REQUIRED_FACTS[expect.format] : expect.required) if (!names.has(required)) problems.push(`The required fact ${required} is missing.`);
  return { valid: problems.length === 0, problems, facts: facts.length, contexts: contexts.size, units: units.size, schemaRef };
}

// ---------------------------------------------------------- preparing them

export type AccountsPreparation = {
  format: AccountsFormat;
  taxonomy: { suite: string; entryPoint: string };
  approvedOn: string;
  signingDirector: { userId: string; name: string };
  creditorsAfterOneYearMinor: number;
  comparatives: { source: ComparativeSource; reference: string | null; averageEmployees: number | null; creditorsAfterOneYearMinor: number | null; lines: Record<string, number> | null };
  current: StatutoryLines;
  prior: StatutoryLines | null;
  sha256: string;
  bytes: number;
  filename: string;
  evidenceId: string;
  validation: { facts: number; contexts: number; checkedAt: string };
  preparedBy: string;
  preparedAt: string;
};

export type BuiltAccounts = { packId: string; packVersion: number; bytes: Buffer; preparation: Omit<AccountsPreparation, 'evidenceId'> };

const sha256Of = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
/** Where the evidence store keeps the file: its address is the prefixed hash. The pack carries the bare hex, as every attachment does. */
export const evidenceAddress = (sha256: string) => `sha256:${sha256}`;

/**
 * Generate and check the accounts for a pack. Writes nothing: the route keeps
 * the file in the evidence store, then `recordAccounts` attaches it.
 */
export function buildAccounts(
  ctx: EngineContext,
  packId: string,
  input: { format: string; approvedOn: string; signingDirectorId: string; creditorsAfterOneYearMinor?: number; comparatives: string; priorLines?: string; priorReference?: string; priorAverageEmployees?: number; priorCreditorsAfterOneYearMinor?: number },
  people: readonly Person[],
): BuiltAccounts {
  guard(ctx, 'U');
  personOnly(ctx, 'Preparing the accounts');
  requireFunction(ctx, 'DIRECTOR', 'Preparing the accounts for the board’s approval');
  const pack = stateOf<StatutoryPack>(ctx, PACK, packId);
  if (!pack) throw new NotFoundError('No statutory pack of this company has that id.');
  if (pack.status === 'SUPERSEDED' || pack.status === 'FILING_READY') throw new DomainError('FINANCE_PACK_STATE', `${packId} is ${pack.status.toLowerCase().replace('_', ' ')}: its accounts are fixed.`, 409);
  const settings = requireSettings(ctx);
  const format = oneOf(input.format, 'format', Object.keys(ACCOUNTS_FORMATS) as AccountsFormat[]);
  const manifest = pack.manifest as {
    entity: { legalName: string; companyNumber: string | null; registrationType: string; framework: string };
    period: { start: string; end: string };
    size: { size: string | null; reason?: string; inputs: { averageEmployees: number } };
    audit: { status: string };
    statements: { profitAndLoss: PnlLike; balanceSheet: SheetLike };
  };
  if (!manifest.entity.companyNumber) throw new DomainError('FINANCE_ACCOUNTS_NOT_A_COMPANY', 'Accounts for Companies House are for a company with a registered number.', 409);
  if (manifest.entity.registrationType !== 'PRIVATE_LIMITED') throw new DomainError('FINANCE_ACCOUNTS_UNSUPPORTED', manifest.entity.registrationType === 'LLP' ? 'An LLP’s accounts carry the statements of the LLP Regulations, which these accounts do not generate.' : 'A public company cannot use the small companies regime; its accounts are not generated here.', 409);
  if (manifest.audit.status === 'AUDIT_REQUIRED') throw new DomainError('FINANCE_ACCOUNTS_UNSUPPORTED', 'Audited accounts carry the auditor’s report and the senior statutory auditor’s name; they are produced with the auditor, not generated here.', 409);
  const size = manifest.size.size;
  if (size !== 'MICRO' && size !== 'SMALL') throw new DomainError('FINANCE_ACCOUNTS_UNSUPPORTED', size ? `The company is ${size.toLowerCase()} by the pack’s size test: only micro-entity and small-company accounts are generated.` : `The pack could not size the company (${manifest.size.reason ?? 'no reason given'}), so no regime can be chosen.`, 409);
  if (format === 'MICRO') {
    if (manifest.entity.framework !== 'FRS105') invalid('format', 'Micro-entity accounts are for a company whose books are kept under FRS 105');
    if (size !== 'MICRO') invalid('format', 'The company is not a micro-entity by the pack’s size test');
  } else if (manifest.entity.framework !== 'FRS102_1A') {
    invalid('format', manifest.entity.framework === 'FRS105' ? 'Books kept under FRS 105 file micro-entity accounts' : 'Small-company accounts are for books kept under FRS 102 Section 1A; full FRS 102 accounts are not generated here');
  }
  if (manifest.statements.profitAndLoss.sections.length === 0) throw new DomainError('FINANCE_ACCOUNTS_UNSUPPORTED', 'Nothing passed through the profit and loss in the year: dormant company accounts are not generated here.', 409);

  const approvedOn = isoDate(input.approvedOn, 'approvedOn');
  if (approvedOn <= pack.yearEnd) invalid('approvedOn', 'The board approves the accounts after the year end');
  if (approvedOn > nowIso().slice(0, 10)) invalid('approvedOn', 'The date the board approved them: not in the future');
  const signer = people.find((person) => person.id === input.signingDirectorId);
  if (!signer || (signer.status !== undefined && signer.status !== 'ACTIVE')) invalid('signingDirectorId', 'Not a person of this company');
  if (!holds(ctx, 'DIRECTOR', signer.id, approvedOn)) invalid('signingDirectorId', 'The person who signs held the director function on the day the board approved the accounts');

  const current = statutoryLines({
    sheet: manifest.statements.balanceSheet,
    pnl: format === 'SMALL_FULL' ? manifest.statements.profitAndLoss : null,
    creditorsAfterOneYearMinor: input.creditorsAfterOneYearMinor ?? 0,
    averageEmployees: manifest.size.inputs.averageEmployees,
    format,
  });

  // The prior year: from these books when they hold it, else entered, else none.
  const source = oneOf(input.comparatives, 'comparatives', Object.keys(COMPARATIVE_SOURCES) as ComparativeSource[]);
  const priorEnd = periods(ctx).filter((period) => period.end < pack.yearStart && period.number === 12).at(-1);
  if (priorEnd && source !== 'BOOKS') invalid('comparatives', 'These books hold the prior year: the comparatives are taken from them');
  let prior: StatutoryLines | null = null;
  let priorPeriod: { start: string; end: string } | null = null;
  let priorAverageEmployees: number | null = null;
  let entered: Record<string, number> | null = null;
  let reference: string | null = null;
  let priorAfter: number | null = null;
  if (source !== 'FIRST_ACCOUNTS') {
    if (typeof input.priorAverageEmployees !== 'number' || !Number.isInteger(input.priorAverageEmployees) || input.priorAverageEmployees < 0) invalid('priorAverageEmployees', 'The average number of employees in the prior year, as the accounts for it say');
    priorAverageEmployees = input.priorAverageEmployees;
  }
  if (source === 'BOOKS') {
    if (!priorEnd) invalid('comparatives', 'These books do not hold the prior year: enter it from the accounts filed for it, or say these are the first accounts');
    const year = periods(ctx).filter((period) => period.fiscalYear === priorEnd.fiscalYear);
    const open = year.filter((period) => period.status !== 'HARD_CLOSED');
    if (open.length) throw new DomainError('FINANCE_PACK_NOT_CLOSED', `The prior year’s periods are hard-closed before they are comparatives: ${open.map((period) => period.id).join(', ')}.`, 409);
    priorPeriod = { start: year[0]!.start, end: priorEnd.end };
    priorAfter = input.priorCreditorsAfterOneYearMinor ?? 0;
    prior = statutoryLines({
      sheet: balanceSheet(ctx, { asOf: priorEnd.end }),
      pnl: format === 'SMALL_FULL' ? profitAndLoss(ctx, { from: priorPeriod.start, to: priorPeriod.end }) : null,
      creditorsAfterOneYearMinor: priorAfter,
      averageEmployees: priorAverageEmployees!,
      format,
    });
  } else if (source === 'ENTERED') {
    reference = text(input.priorReference, 'priorReference', 3, 200);
    entered = parseEnteredLines(text(input.priorLines, 'priorLines', 3, 4000), format);
    prior = enteredStatutory(entered, format, priorAverageEmployees!);
    const start = new Date(Date.parse(`${pack.yearStart}T00:00:00Z`));
    const priorStart = new Date(Date.UTC(start.getUTCFullYear() - 1, start.getUTCMonth(), start.getUTCDate())).toISOString().slice(0, 10);
    priorPeriod = { start: priorStart, end: new Date(Date.parse(`${pack.yearStart}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10) };
  }

  const amends = (pack as StatutoryPack).amends ?? null;
  const document = accountsDocument({
    format,
    companyName: settings.legalName,
    companyNumber: manifest.entity.companyNumber,
    periodStart: pack.yearStart,
    periodEnd: pack.yearEnd,
    priorPeriod,
    current,
    prior,
    approvedOn,
    signingDirector: signer.name,
    amended: amends ? { originalDeliveredOn: amends.originalDeliveredOn, originalReference: amends.originalReference, reason: amends.reason } : null,
  });
  const check = validateIxbrl(document, { format, companyNumber: manifest.entity.companyNumber });
  if (!check.valid) throw new DomainError('FINANCE_IXBRL_INVALID', `The generated accounts failed their own check, so nothing is kept: ${check.problems.slice(0, 5).join(' ')}`, 500);
  const bytes = Buffer.from(document, 'utf8');
  const entryPoint = format === 'MICRO' ? TAXONOMY.entryPoints.FRS105 : TAXONOMY.entryPoints.FRS102;
  return {
    packId,
    packVersion: pack.version,
    bytes,
    preparation: {
      format,
      taxonomy: { suite: TAXONOMY.suite, entryPoint },
      approvedOn,
      signingDirector: { userId: signer.id, name: signer.name },
      creditorsAfterOneYearMinor: current.creditorsAfterOneYear,
      comparatives: { source, reference, averageEmployees: priorAverageEmployees, creditorsAfterOneYearMinor: priorAfter, lines: entered },
      current,
      prior,
      sha256: sha256Of(bytes),
      bytes: bytes.length,
      filename: `${manifest.entity.companyNumber}-${pack.yearEnd}${amends ? '-amended' : ''}-accounts.xhtml`,
      validation: { facts: check.facts, contexts: check.contexts, checkedAt: nowIso() },
      preparedBy: ctx.auth.actorId,
      preparedAt: nowIso(),
    },
  };
}

/**
 * Attach generated accounts, once the file is held: the iXBRL and the version
 * for the public register are the same file. Any review or approval is
 * withdrawn — the pack changed.
 */
export function recordAccounts(ctx: EngineContext, built: BuiltAccounts): StatutoryPack {
  guard(ctx, 'U');
  personOnly(ctx, 'Preparing the accounts');
  requireFunction(ctx, 'DIRECTOR', 'Preparing the accounts for the board’s approval');
  const current = stateOf<StatutoryPack>(ctx, PACK, built.packId);
  if (!current) throw new NotFoundError('No statutory pack of this company has that id.');
  if (current.version !== built.packVersion) throw new DomainError('FINANCE_STALE_DECISION', 'The pack changed while the accounts were generated. Prepare them again.', 409);
  const evidence = registerEvidence(ctx, { type: 'STATUTORY_ACCOUNTS_IXBRL', hash: evidenceAddress(built.preparation.sha256), description: `Accounts in iXBRL — ${built.preparation.filename}`, linkedEntities: [entityOf(ctx, PACK, current.id)] });
  const accounts: AccountsPreparation = { ...built.preparation, evidenceId: evidence.refId };
  const at = nowIso();
  const reference = `Generated by CONSTRUX: ${accounts.filename} (${ACCOUNTS_FORMATS[accounts.format].split(':')[0]})`;
  const replaced = new Set<ArtifactKind>(['IXBRL_ACCOUNTS', 'PUBLIC_FILING_EXTRACT']);
  const artifacts = [
    ...current.artifacts.filter((entry) => !replaced.has(entry.kind)),
    ...[...replaced].filter((kind) => kind !== 'PUBLIC_FILING_EXTRACT' || current.requiredArtifacts.includes('PUBLIC_FILING_EXTRACT')).map((kind) => ({ kind, sha256: accounts.sha256, reference, by: ctx.auth.actorId, at })),
  ];
  const { version: _v, accountantReview: _a, directorApproval: _d, ...rest } = current;
  const withdrawn = Boolean(current.accountantReview || current.directorApproval);
  const next: StatutoryPack = {
    ...rest,
    artifacts,
    accounts,
    manifestHash: hashPack({ manifest: current.manifest, artifacts, ledgerFingerprint: current.ledgerFingerprint }),
    status: 'GENERATED',
    history: [...rest.history, { at, by: ctx.auth.actorId, status: 'GENERATED', note: `Accounts generated in iXBRL (${accounts.format})${withdrawn ? '; approvals withdrawn' : ''}` }],
  };
  write(ctx, { eventType: 'FINANCE_PACK_ACCOUNTS_PREPARED', entity: entityOf(ctx, PACK, current.id), nextState: next, reason: `${ACCOUNTS_FORMATS[accounts.format]} — approved by the board on ${accounts.approvedOn}, signed by ${accounts.signingDirector.name}` });
  return next;
}

/** What the screen offers before the accounts are generated: the formats, the comparative sources, the lines to enter for a prior year. */
export function accountsOptions(ctx: EngineContext) {
  guardRead(ctx);
  return {
    formats: ACCOUNTS_FORMATS,
    comparativeSources: COMPARATIVE_SOURCES,
    enteredLines: { MICRO: ENTERED_BALANCE_KEYS.MICRO, SMALL_FILLETED: ENTERED_BALANCE_KEYS.SMALL, SMALL_FULL: [...ENTERED_BALANCE_KEYS.SMALL, ...ENTERED_PNL_KEYS] },
    taxonomy: TAXONOMY,
  };
}

type AccountsStore = { fetch(tenantId: string, hash: string): Promise<{ bytes: Buffer; contentType: string }> };

/**
 * The accounts iXBRL a pack carries, read back from the evidence store and
 * checked against the hash on the pack. For anything that files the accounts —
 * Companies House, or the CT600 that attaches them.
 */
export async function accountsIxbrl(ctx: EngineContext, store: AccountsStore, packId: string): Promise<{ bytes: Buffer; sha256: string; filename: string; format: AccountsFormat }> {
  guardRead(ctx);
  const pack = stateOf<StatutoryPack>(ctx, PACK, packId);
  if (!pack) throw new NotFoundError('No statutory pack of this company has that id.');
  if (!pack.accounts) throw new DomainError('FINANCE_ACCOUNTS_NOT_PREPARED', 'No accounts have been generated for this pack.', 409);
  const held = await store.fetch(ctx.tenantId, evidenceAddress(pack.accounts.sha256));
  if (sha256Of(held.bytes) !== pack.accounts.sha256) throw new DomainError('FINANCE_ACCOUNTS_ALTERED', 'The accounts file held does not match the hash on the pack. Nothing is filed from it.', 500);
  return { bytes: held.bytes, sha256: pack.accounts.sha256, filename: pack.accounts.filename, format: pack.accounts.format };
}
