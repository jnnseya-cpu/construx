/**
 * The starter chart of accounts for a UK construction company (specification
 * §4.1). Starter configuration, not an industry standard: an entity adopts it,
 * then adds and retires accounts of its own through the chart register.
 *
 * Two flags carry the rules the posting engine enforces:
 *
 *   - `control` names the subledger an account is the control of. A line on a
 *     control account must carry the subledger record it moves (the invoice,
 *     the claim, the receipt), and a manual journal may not touch one at all —
 *     corrections go through the subledger so the two cannot drift (§5.1).
 *   - `cash` marks the bank and cash accounts the bank reconciliation reads.
 */

export type AccountType = 'ASSET' | 'LIABILITY' | 'EQUITY' | 'REVENUE' | 'EXPENSE';
export type ControlLedger =
  | 'AR'
  | 'AP'
  | 'VAT'
  | 'CIS_PAYABLE'
  | 'CIS_SUFFERED'
  | 'EMPLOYEE'
  | 'GRNI'
  | 'PAYROLL'
  | 'FIXED_ASSET'
  | 'CONTRACT'
  | 'RETENTION'
  | 'CARD'
  | 'INTERCOMPANY'
  | 'LEASE'
  | 'INVENTORY';

export type ChartAccount = {
  code: string;
  name: string;
  type: AccountType;
  /** Where the P&L line falls: direct cost vs overhead decides gross profit. */
  reportGroup: string;
  control?: ControlLedger;
  cash?: true;
  /** Restricted cash: shown, never counted as available (spec §9.4). */
  restricted?: true;
  /** A bank account kept in a foreign currency (`fx.ts`): every line on it carries the amount in that currency. */
  currency?: string;
};

const a = (code: string, name: string, type: AccountType, reportGroup: string, extra: Partial<ChartAccount> = {}): ChartAccount => ({ code, name, type, reportGroup, ...extra });

export const STARTER_CHART: readonly ChartAccount[] = [
  // 1000–1199 current assets
  a('1000', 'Bank — current account', 'ASSET', 'Cash at bank', { cash: true }),
  a('1010', 'Bank — deposit account', 'ASSET', 'Cash at bank', { cash: true }),
  a('1020', 'Restricted cash — bond collateral', 'ASSET', 'Restricted cash', { cash: true, restricted: true }),
  a('1030', 'Petty cash', 'ASSET', 'Cash at bank', { cash: true }),
  a('1050', 'Bank clearing — transfers in transit', 'ASSET', 'Cash at bank'),
  a('1100', 'Trade receivables', 'ASSET', 'Trade and other receivables', { control: 'AR' }),
  a('1110', 'Contract assets — unbilled revenue', 'ASSET', 'Contract assets', { control: 'CONTRACT' }),
  a('1120', 'Retention receivable', 'ASSET', 'Trade and other receivables', { control: 'RETENTION' }),
  a('1130', 'CIS suffered — recoverable', 'ASSET', 'Trade and other receivables', { control: 'CIS_SUFFERED' }),
  a('1140', 'VAT input — recoverable', 'ASSET', 'Trade and other receivables', { control: 'VAT' }),
  a('1150', 'Employee advances', 'ASSET', 'Trade and other receivables', { control: 'EMPLOYEE' }),
  a('1160', 'Prepayments and deposits', 'ASSET', 'Trade and other receivables'),
  a('1170', 'Intercompany receivable', 'ASSET', 'Amounts owed by group undertakings', { control: 'INTERCOMPANY' }),
  // 1200–1499 inventory and fixed assets
  a('1200', 'Materials inventory', 'ASSET', 'Inventories', { control: 'INVENTORY' }),
  a('1300', 'Plant and equipment — cost', 'ASSET', 'Tangible fixed assets', { control: 'FIXED_ASSET' }),
  a('1310', 'Motor vehicles — cost', 'ASSET', 'Tangible fixed assets', { control: 'FIXED_ASSET' }),
  a('1320', 'Right-of-use assets', 'ASSET', 'Tangible fixed assets', { control: 'LEASE' }),
  a('1390', 'Accumulated depreciation', 'ASSET', 'Tangible fixed assets', { control: 'FIXED_ASSET' }),
  a('1400', 'Investments in subsidiaries', 'ASSET', 'Investments'),
  // 2000–2199 trade liabilities
  a('2000', 'Trade creditors', 'LIABILITY', 'Trade and other payables', { control: 'AP' }),
  a('2010', 'Subcontractor creditors', 'LIABILITY', 'Trade and other payables', { control: 'AP' }),
  a('2020', 'Employee expenses payable', 'LIABILITY', 'Trade and other payables', { control: 'EMPLOYEE' }),
  a('2030', 'Goods received not invoiced', 'LIABILITY', 'Accruals', { control: 'GRNI' }),
  a('2040', 'Accrued costs', 'LIABILITY', 'Accruals'),
  a('2050', 'Retention payable', 'LIABILITY', 'Trade and other payables', { control: 'RETENTION' }),
  a('2060', 'Contract liabilities — billed in advance', 'LIABILITY', 'Contract liabilities', { control: 'CONTRACT' }),
  a('2070', 'Company card liability', 'LIABILITY', 'Trade and other payables', { control: 'CARD' }),
  // 2200–2399 statutory and financing liabilities
  a('2200', 'VAT output', 'LIABILITY', 'Taxation and social security', { control: 'VAT' }),
  a('2210', 'VAT control — return liability', 'LIABILITY', 'Taxation and social security', { control: 'VAT' }),
  a('2220', 'CIS deductions payable', 'LIABILITY', 'Taxation and social security', { control: 'CIS_PAYABLE' }),
  a('2230', 'PAYE and NIC payable', 'LIABILITY', 'Taxation and social security', { control: 'PAYROLL' }),
  a('2240', 'Pension contributions payable', 'LIABILITY', 'Taxation and social security', { control: 'PAYROLL' }),
  a('2245', 'Net wages payable', 'LIABILITY', 'Trade and other payables', { control: 'PAYROLL' }),
  a('2250', 'Corporation tax payable', 'LIABILITY', 'Taxation and social security'),
  a('2260', 'Intercompany payable', 'LIABILITY', 'Amounts owed to group undertakings', { control: 'INTERCOMPANY' }),
  a('2270', 'Provisions', 'LIABILITY', 'Provisions'),
  a('2300', 'Bank loans', 'LIABILITY', 'Borrowings'),
  a('2310', 'Lease liabilities', 'LIABILITY', 'Borrowings', { control: 'LEASE' }),
  a('2320', "Director's loan account", 'LIABILITY', 'Amounts owed to directors'),
  a('2390', 'Suspense — unmatched bank movements', 'LIABILITY', 'Suspense'),
  // 3000–3999 equity
  a('3000', 'Share capital', 'EQUITY', 'Capital and reserves'),
  a('3100', 'Retained earnings', 'EQUITY', 'Capital and reserves'),
  a('3200', 'Dividends paid', 'EQUITY', 'Capital and reserves'),
  a('3300', 'Drawings', 'EQUITY', 'Capital and reserves'),
  a('3400', 'Opening balance equity', 'EQUITY', 'Capital and reserves'),
  // 4000–4999 revenue
  a('4000', 'Construction contract revenue', 'REVENUE', 'Turnover'),
  a('4010', 'Approved variations revenue', 'REVENUE', 'Turnover'),
  a('4020', 'Consultancy revenue', 'REVENUE', 'Turnover'),
  a('4030', 'Plant and service hire revenue', 'REVENUE', 'Turnover'),
  a('4040', 'Intercompany service revenue', 'REVENUE', 'Turnover'),
  a('4900', 'Other income', 'REVENUE', 'Other operating income'),
  // 5000–5999 direct cost
  a('5000', 'Direct labour', 'EXPENSE', 'Cost of sales'),
  a('5010', 'Subcontractors', 'EXPENSE', 'Cost of sales'),
  a('5020', 'Materials', 'EXPENSE', 'Cost of sales'),
  a('5030', 'Plant and hire', 'EXPENSE', 'Cost of sales'),
  a('5040', 'Site travel and fleet — direct', 'EXPENSE', 'Cost of sales'),
  a('5050', 'Site preliminaries', 'EXPENSE', 'Cost of sales'),
  a('5060', 'Design and testing', 'EXPENSE', 'Cost of sales'),
  a('5070', 'Intercompany services — direct', 'EXPENSE', 'Cost of sales'),
  a('5080', 'Direct depreciation', 'EXPENSE', 'Cost of sales'),
  a('5090', 'Irrecoverable VAT — direct', 'EXPENSE', 'Cost of sales'),
  // 6000–6999 overheads
  a('6000', 'Head office payroll', 'EXPENSE', 'Administrative expenses'),
  a('6010', 'Rent and rates', 'EXPENSE', 'Administrative expenses'),
  a('6020', 'Insurance', 'EXPENSE', 'Administrative expenses'),
  a('6030', 'Professional fees', 'EXPENSE', 'Administrative expenses'),
  a('6040', 'IT and software', 'EXPENSE', 'Administrative expenses'),
  a('6050', 'Tender costs', 'EXPENSE', 'Administrative expenses'),
  a('6060', 'Travel and subsistence — overhead', 'EXPENSE', 'Administrative expenses'),
  a('6070', 'Fleet — overhead', 'EXPENSE', 'Administrative expenses'),
  a('6080', 'Entertainment — disallowable', 'EXPENSE', 'Administrative expenses'),
  a('6090', 'Bank charges', 'EXPENSE', 'Administrative expenses'),
  a('6100', 'Training and certification', 'EXPENSE', 'Administrative expenses'),
  a('6110', 'Central depreciation', 'EXPENSE', 'Administrative expenses'),
  a('6190', 'Sundry expenses', 'EXPENSE', 'Administrative expenses'),
  // 7000–7999 finance and other
  a('7000', 'Interest and lease finance cost', 'EXPENSE', 'Interest payable'),
  a('7010', 'Foreign exchange differences', 'EXPENSE', 'Other gains and losses'),
  a('7020', 'Gain or loss on disposal', 'EXPENSE', 'Other gains and losses'),
  a('7030', 'Bad debts and impairment', 'EXPENSE', 'Administrative expenses'),
  // 8000–8999 tax
  a('8000', 'Current tax expense', 'EXPENSE', 'Tax on profit'),
  a('8010', 'Deferred tax expense', 'EXPENSE', 'Tax on profit'),
];

/** Debits increase assets and expenses; credits increase the rest. */
export const normalBalance = (type: AccountType): 'DEBIT' | 'CREDIT' => (type === 'ASSET' || type === 'EXPENSE' ? 'DEBIT' : 'CREDIT');

/** The P&L report groups that sit above gross profit. */
export const DIRECT_COST_GROUP = 'Cost of sales';
