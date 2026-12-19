import { createHash } from 'node:crypto';
import { DomainError, NotFoundError } from '../../core/errors.ts';
import { registerEvidence, write, type EngineContext } from '../../engines/context.ts';
import { attr, childElements, parseXml, textOf, type XmlElement } from '../../identity/saml.ts';
import { text } from '../commercialrisk/common.ts';
import { unseal } from '../purchasing/treasury.ts';
import { entityOf, guard, guardRead, independent, nowIso, personOnly, requireFunction, stateOf, states, type Person } from './common.ts';
import { CT600_DECLARATION, CT600_FILING, CT_CATEGORIES, CT_COMPUTATION, ct600Id, recordCtFiledOnline, type CtCategory, type CtComputation } from './corptax.ts';
import { IRMARK_PLACEHOLDER, element, escapeXml, govTalkConfigured, govTalkOptions, type GovTalkOutcome } from './govtalk.ts';
import { acceptedOn, askHmrc, refuseRejected, sendToHmrc, settleOutcome, type OnlineFiling } from './hmrcfiling.ts';
import { hmrcFilingView, openHmrcSender } from './hmrcsender.ts';
import { CH_IDENTIFIER_SCHEME, accountsIxbrl, evidenceAddress, longDate, validateIxbrl, type AccountsFormat } from './ixbrl.ts';
import { PACK, type StatutoryPack } from './pack.ts';
import { profitAndLoss } from './reports.ts';
import { REGISTRATION, registrationOn, requireSettings } from './setup.ts';

/**
 * The Company Tax Return (CT600) filed with HMRC from here, through HMRC's
 * Transaction Engine (`govtalk.ts`, class `HMRC-CT-CT600`).
 *
 * **The return.** HMRC's CT600 schema, namespace
 * `http://www.govtalk.gov.uk/taxation/CT/5`, the version HMRC has in live use
 * (artefacts v1.994, `SchemaVersion` 2025-v1.994): an `IRenvelope` whose
 * header carries the UTR key, the period end, the currency, the manifest, the
 * IRmark and the sender's capacity, and a `CompanyTaxReturn` with the company
 * (name, Companies House number, UTR, company type 0), the period, the
 * accounts and computations attached for this period, turnover, trading
 * profits, profits chargeable, the tax for each financial year at the rate the
 * approved computation charged it with marginal relief as computed, the
 * associated companies, the tax payable, the declaration and the two iXBRL
 * documents. Element names, order and HMRC's arithmetic rules on them (rules
 * 9151, 9186, 9198, 9204, 9214, 9234, 9248, 9339, 9347, 9417) are taken from
 * HMRC's own CT600 XSD, box map and business-rules file as published in the
 * open-source `open-ct600` client (github.com/DJRHails/open-ct600, specs/hmrc,
 * MIT, which mirrors HMRC's published CT600 artefacts) and cross-checked against HMRC's sample "CT600 for inserting iXBRL
 * computations attachments". HMRC's pages could not be read from where this
 * was built; the first submission to HMRC's test service is what proves the
 * document against HMRC.
 *
 * **What it is filed from.** An approved computation (`corptax.ts`) — never a
 * draft, never one with a specialist item, never one with a trading loss —
 * whose figures are already the return's: taxable profits in whole pounds and
 * each financial year's tax worked as the return works it. The accounts are
 * the iXBRL generated for the approved statutory pack of the same period
 * (`ixbrl.ts`); the computation is generated here in HMRC's Corporation Tax
 * computational taxonomy and checked as the accounts are. The UTR is the
 * company's verified corporation tax registration.
 *
 * **The computation taxonomy.** HMRC accepts the 2024 computational taxonomy
 * (`http://www.hmrc.gov.uk/schemas/ct/comp/2024-01-01/ct-comp-2024.xsd`) for
 * periods ending on or before 31 March 2026 ("Corporation Tax: taxonomies
 * accepted by HMRC"). HMRC lists a 2025 computational taxonomy for later
 * periods, but its entry point and namespace could not be confirmed from any
 * published source reachable here, so a period ending after 31 March 2026 is
 * refused with that reason rather than filed under a guessed address. The
 * element names are those of the validated example and generator in
 * `open-ct600` (specs/ixbrl, checked with Arelle against HMRC's CT2024
 * package). An adjustment no confirmed element states is refused by name.
 *
 * **Three people's acts.** The tax function or finance controller prepares it
 * against the approved computation's hash, stating the trade and that the
 * company is not a partner in a firm; a director who did not prepare it
 * submits it with HMRC's declaration on screen; HMRC's answer is recorded
 * whatever it is. A live acceptance is the computation's submission, with
 * HMRC's receipt; in HMRC's test services an acceptance is a test result and
 * the return stays due. An amended return is not filed from here.
 */

export const CT600_CLASS = 'HMRC-CT-CT600';
const CT_NAMESPACE = 'http://www.govtalk.gov.uk/taxation/CT/5';
const SCHEMA_VERSION = '2025-v1.994';
/** CT600 box 4: 0 is a company that is none of the special types — the ordinary trading company. */
const COMPANY_TYPE = '0';
const SIGNATORY_STATUS = 'Director';

/** The computational taxonomies HMRC accepts whose entry point could be confirmed, by the period ends each covers. */
export const CT_COMP_TAXONOMIES = [
  {
    name: 'HMRC Corporation Tax computational taxonomy 2024',
    entryPoint: 'http://www.hmrc.gov.uk/schemas/ct/comp/2024-01-01/ct-comp-2024.xsd',
    namespace: 'http://www.hmrc.gov.uk/schemas/ct/comp/2024-01-01',
    periodsEndingOnOrBefore: '2026-03-31',
  },
] as const;
export type CtCompTaxonomy = (typeof CT_COMP_TAXONOMIES)[number];

export function ctCompTaxonomyFor(periodEnd: string): CtCompTaxonomy | null {
  return CT_COMP_TAXONOMIES.find((taxonomy) => periodEnd <= taxonomy.periodsEndingOnOrBefore) ?? null;
}

const TAXONOMY_UNCONFIRMED = 'HMRC accepts its 2024 computational taxonomy only for periods ending on or before 31 March 2026. It lists a 2025 taxonomy for later periods, but that taxonomy’s entry point and namespace could not be confirmed from a published source, so a computation tagged in it is not generated here rather than guessed. File this return outside CONSTRUX and record HMRC’s receipt.';

/**
 * Each computation adjustment as the computational taxonomy states it: the
 * element, for the direction it may take. A category or direction with no
 * confirmed element is refused by name, never tagged under a near miss.
 */
const ADJUSTMENT_ELEMENTS: Partial<Record<CtCategory, { ADD?: string; DEDUCT?: string }>> = {
  DEPRECIATION: { ADD: 'ct-comp:AdjustmentsDepreciation' },
  ENTERTAINMENT: { ADD: 'ct-comp:AdjustmentsEntertaining' },
  OTHER_DISALLOWABLE: { ADD: 'ct-comp:AdjustmentsOtherAdditions' },
  // A book loss on disposal added back is another addition; a book gain taken out has no confirmed element.
  DISPOSAL: { ADD: 'ct-comp:AdjustmentsOtherAdditions' },
  CAPITAL_ALLOWANCES: { DEDUCT: 'ct-comp:TotalCapitalAllowances' },
};
const ADJUSTMENT_LABELS: Record<string, string> = {
  'ct-comp:AdjustmentsDepreciation': 'Add: depreciation',
  'ct-comp:AdjustmentsEntertaining': 'Add: entertaining',
  'ct-comp:AdjustmentsOtherAdditions': 'Add: other disallowable items',
  'ct-comp:TotalCapitalAllowances': 'Less: capital allowances',
};

/** The facts HMRC requires in a computation (company, reference, periods, partner in a firm) and the ones this return's figures rest on. */
export const CT_COMP_REQUIRED_FACTS = [
  'ct-comp:CompanyName',
  'ct-comp:TaxReference',
  'ct-comp:PeriodOfAccountStartDate',
  'ct-comp:PeriodOfAccountEndDate',
  'ct-comp:StartOfPeriodCoveredByReturn',
  'ct-comp:EndOfPeriodCoveredByReturn',
  'ct-comp:CompanyIsAPartnerInAFirm',
  'ct-comp:ProfitLossPerAccounts',
  'ct-comp:AdjustedProfitForThePeriod',
  'ct-comp:NetTradingProfits',
  'ct-comp:TotalProfitsChargeableToCorporationTax',
  'ct-comp:CorporationTaxChargeable',
  'ct-comp:TaxChargeable',
] as const;

// ------------------------------------------------------------------ the figures

export type Ct600Figures = {
  turnoverMinor: number;
  /** Boxes 155, 165, 235, 300 and 315: the computation's taxable profits, in whole pounds. */
  chargeableMinor: number;
  associatedCompanies: number;
  /** Box 329: charged at the small profits rate or with marginal relief in some year. */
  smallOrMarginal: boolean;
  years: Array<{ financialYear: number; profitMinor: number; ratePercent: number; taxMinor: number }>;
  /** Box 430. */
  corporationTaxMinor: number;
  /** Box 435. */
  marginalReliefMinor: number;
  /** Boxes 440, 475, 510 and 525. */
  taxPayableMinor: number;
};

/**
 * The CT600's figures, read off an approved computation, and what stops it
 * being filed from here. Pure.
 */
export function ct600Figures(computation: CtComputation, turnoverMinor: number): { figures: Ct600Figures | null; problems: string[] } {
  const problems: string[] = [];
  if (computation.specialist.length) problems.push(`${computation.specialist.map((category) => CT_CATEGORIES[category].label).join(', ')} need a tax specialist: a computation with them is not filed from here.`);
  if (computation.lossMinor > 0) problems.push('The period made a trading loss. The return then states the loss and how it is used (boxes 780 to 790), which this return does not carry: file it outside CONSTRUX.');
  if (turnoverMinor < 0) problems.push('The turnover in the books for the period is negative; HMRC’s return takes none.');
  if (computation.taxableProfitsMinor % 100 !== 0 || computation.slices.some((slice) => slice.profitsMinor % 100 !== 0 || slice.ratePercent === undefined)) {
    problems.push('This computation was prepared before taxable profits were stated in whole pounds, as HMRC’s return states them. Prepare a revision and have it approved; it is then filed on the same figures it provides for.');
  }
  if (computation.slices.length > 2) problems.push('An accounting period spans at most two financial years.');
  for (const adjustment of computation.adjustments) {
    if (!CT_CATEGORIES[adjustment.category].specialist && !ADJUSTMENT_ELEMENTS[adjustment.category]?.[adjustment.direction]) {
      problems.push(`${adjustment.id} (${CT_CATEGORIES[adjustment.category].label}, ${adjustment.direction === 'ADD' ? 'added' : 'deducted'}): no element of HMRC’s computational taxonomy that could be confirmed from a published source states this adjustment, so the computation is not generated with it.`);
    }
  }
  if (problems.length) return { figures: null, problems };
  // With no profits chargeable the return states no financial year (rule 9188 asks for one only where there are).
  const years = (computation.taxableProfitsMinor > 0 ? computation.slices : []).map((slice) => ({ financialYear: slice.financialYear, profitMinor: slice.profitsMinor, ratePercent: slice.ratePercent, taxMinor: (slice.profitsMinor * slice.ratePercent) / 100 }));
  const corporationTaxMinor = years.reduce((sum, year) => sum + year.taxMinor, 0);
  const marginalReliefMinor = computation.slices.reduce((sum, slice) => sum + slice.marginalReliefMinor, 0);
  const taxPayableMinor = corporationTaxMinor - marginalReliefMinor;
  if (taxPayableMinor !== computation.taxMinor || years.some((year) => !Number.isInteger(year.taxMinor))) {
    return { figures: null, problems: [`The return’s tax (${taxPayableMinor}) does not agree with the approved computation’s (${computation.taxMinor}). Prepare a revision and have it approved.`] };
  }
  return {
    figures: {
      turnoverMinor: Math.floor(turnoverMinor / 100) * 100,
      chargeableMinor: computation.taxableProfitsMinor,
      associatedCompanies: computation.associatedCompanies,
      smallOrMarginal: computation.slices.some((slice) => slice.profitsMinor > 0 && (slice.band === 'SMALL' || slice.band === 'MARGINAL')),
      years,
      corporationTaxMinor,
      marginalReliefMinor,
      taxPayableMinor,
    },
    problems: [],
  };
}

const wholePounds = (minorValue: number) => `${Math.trunc(minorValue / 100)}.00`;
const poundsAndPence = (minorValue: number) => `${Math.trunc(minorValue / 100)}.${String(Math.abs(minorValue) % 100).padStart(2, '0')}`;

// ------------------------------------------------------------- the computation

type ComputationInput = {
  companyName: string;
  companyNumber: string;
  utr: string;
  periodStart: string;
  periodEnd: string;
  tradeDescription: string;
  profitBeforeTaxMinor: number;
  adjustments: CtComputation['adjustments'];
  figures: Ct600Figures;
  taxonomy: CtCompTaxonomy;
};

const grouped = (minorValue: number, decimals: 0 | 2) => (Math.abs(minorValue) / 100).toLocaleString('en-GB', { minimumFractionDigits: decimals, maximumFractionDigits: decimals });

/**
 * The tax computation in Inline XBRL, tagged in HMRC's computational taxonomy.
 * Pure: the same computation gives the same bytes.
 */
export function computationDocument(input: ComputationInput): string {
  const scheme = escapeXml(CH_IDENTIFIER_SCHEME);
  const number = escapeXml(input.companyNumber);
  const company = `<xbrli:segment><xbrldi:explicitMember dimension="ct-comp:BusinessTypeDimension">ct-comp:Company</xbrldi:explicitMember></xbrli:segment>`;
  const trade = `<xbrli:segment><xbrldi:explicitMember dimension="ct-comp:BusinessTypeDimension">ct-comp:Trade</xbrldi:explicitMember><xbrldi:explicitMember dimension="ct-comp:TerritoryDimension">ct-comp:UK</xbrldi:explicitMember><xbrldi:typedMember dimension="ct-comp:BusinessNameDimension"><ct-comp:BusinessNameDomain>${escapeXml(input.tradeDescription)}</ct-comp:BusinessNameDomain></xbrldi:typedMember></xbrli:segment>`;
  const context = (id: string, segment: string, period: string) => `<xbrli:context id="${id}"><xbrli:entity><xbrli:identifier scheme="${scheme}">${number}</xbrli:identifier>${segment}</xbrli:entity><xbrli:period>${period}</xbrli:period></xbrli:context>`;
  const duration = `<xbrli:startDate>${input.periodStart}</xbrli:startDate><xbrli:endDate>${input.periodEnd}</xbrli:endDate>`;
  const money = (name: string, contextRef: string, minorValue: number, decimals: 0 | 2) =>
    `<ix:nonFraction name="${name}" contextRef="${contextRef}" unitRef="GBP" decimals="${decimals}" format="ixt:numdotdecimal"${minorValue < 0 ? ' sign="-"' : ''}>${grouped(minorValue, decimals)}</ix:nonFraction>`;
  const nonNumeric = (name: string, contextRef: string, value: string, format?: string) => `<ix:nonNumeric name="${name}" contextRef="${contextRef}"${format ? ` format="${format}"` : ''}>${escapeXml(value)}</ix:nonNumeric>`;
  const dated = (name: string, iso: string) => nonNumeric(name, 'info-end', longDate(iso), 'ixt:datedaymonthyearen');
  const row = (label: string, cell: string) => `<tr><td>${escapeXml(label)}</td><td class="n">${cell}</td></tr>`;
  const bracketed = (cell: string) => `(${cell})`;

  const totals = new Map<string, number>();
  for (const adjustment of input.adjustments) {
    const name = ADJUSTMENT_ELEMENTS[adjustment.category]![adjustment.direction]!;
    totals.set(name, (totals.get(name) ?? 0) + adjustment.amountMinor);
  }
  const adds = input.adjustments.filter((entry) => entry.direction === 'ADD').reduce((sum, entry) => sum + entry.amountMinor, 0);
  const deducts = input.adjustments.filter((entry) => entry.direction === 'DEDUCT').reduce((sum, entry) => sum + entry.amountMinor, 0);
  const adjusted = input.profitBeforeTaxMinor + adds - deducts;
  const { figures } = input;

  const yearRows = figures.years.flatMap((year, index) => {
    const n = index + 1;
    return [
      row('Financial year', nonNumeric(`ct-comp:FinancialYear${n}CoveredByTheReturn`, 'company-dur', String(year.financialYear))),
      row('Profits chargeable', money(`ct-comp:FY${n}AmountOfProfitChargeableAtFirstRate`, 'company-dur', year.profitMinor, 0)),
      row('Rate of tax', `<ix:nonFraction name="ct-comp:FY${n}FirstRateOfTax" contextRef="company-dur" unitRef="pure" decimals="2" scale="-2">${year.ratePercent}</ix:nonFraction>%`),
      row('Tax at this rate', money(`ct-comp:FY${n}TaxAtFirstRate`, 'company-dur', year.taxMinor, 2)),
    ];
  });

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:ix="http://www.xbrl.org/2013/inlineXBRL" xmlns:ixt="http://www.xbrl.org/inlineXBRL/transformation/2011-07-31" xmlns:xbrli="http://www.xbrl.org/2003/instance" xmlns:xbrldi="http://xbrl.org/2006/xbrldi" xmlns:link="http://www.xbrl.org/2003/linkbase" xmlns:xlink="http://www.w3.org/1999/xlink" xmlns:iso4217="http://www.xbrl.org/2003/iso4217"',
    ` xmlns:ct-comp="${input.taxonomy.namespace}" xml:lang="en">`,
    `<head><meta http-equiv="Content-Type" content="text/html; charset=UTF-8"/><title>${escapeXml(input.companyName)} — corporation tax computation for the period ended ${longDate(input.periodEnd)}</title>`,
    '<style type="text/css">body{font-family:sans-serif;font-size:10pt}td.n{text-align:right;width:120px}table{border-collapse:collapse;margin-bottom:12px}</style></head>',
    '<body>',
    '<div style="display:none"><ix:header>',
    `<ix:references><link:schemaRef xlink:type="simple" xlink:href="${input.taxonomy.entryPoint}"/></ix:references>`,
    '<ix:resources>',
    context('info-end', company, `<xbrli:instant>${input.periodEnd}</xbrli:instant>`),
    context('company-dur', company, duration),
    context('trade-dur', trade, duration),
    '<xbrli:unit id="GBP"><xbrli:measure>iso4217:GBP</xbrli:measure></xbrli:unit>',
    '<xbrli:unit id="pure"><xbrli:measure>xbrli:pure</xbrli:measure></xbrli:unit>',
    '</ix:resources>',
    '</ix:header></div>',
    `<h1>${nonNumeric('ct-comp:CompanyName', 'info-end', input.companyName)}</h1>`,
    `<p>Company number ${number}</p>`,
    '<table>',
    `<tr><td>Tax reference</td><td>${nonNumeric('ct-comp:TaxReference', 'info-end', input.utr)}</td></tr>`,
    `<tr><td>Period of account</td><td>${dated('ct-comp:PeriodOfAccountStartDate', input.periodStart)} to ${dated('ct-comp:PeriodOfAccountEndDate', input.periodEnd)}</td></tr>`,
    `<tr><td>Period covered by the return</td><td>${dated('ct-comp:StartOfPeriodCoveredByReturn', input.periodStart)} to ${dated('ct-comp:EndOfPeriodCoveredByReturn', input.periodEnd)}</td></tr>`,
    `<tr><td>Company is a partner in a firm</td><td>${nonNumeric('ct-comp:CompanyIsAPartnerInAFirm', 'company-dur', 'No', 'ixt:booleanfalse')}</td></tr>`,
    '</table>',
    `<h2>Adjustment of trading profit — ${nonNumeric('ct-comp:DescriptionOfTrade', 'trade-dur', input.tradeDescription)}</h2>`,
    '<table>',
    row('Profit per accounts', input.profitBeforeTaxMinor < 0 ? bracketed(money('ct-comp:ProfitLossPerAccounts', 'trade-dur', input.profitBeforeTaxMinor, 2)) : money('ct-comp:ProfitLossPerAccounts', 'trade-dur', input.profitBeforeTaxMinor, 2)),
    ...[...totals].map(([name, total]) => row(ADJUSTMENT_LABELS[name] ?? name, name === 'ct-comp:TotalCapitalAllowances' ? bracketed(money(name, 'trade-dur', total, 2)) : money(name, 'trade-dur', total, 2))),
    row('Adjusted trading profit', money('ct-comp:AdjustedProfitForThePeriod', 'trade-dur', adjusted, 2)),
    '</table>',
    input.adjustments.length
      ? `<table><tr><th>Adjustment</th><th>Reference</th><th>Workpaper</th><th>Amount</th></tr>${input.adjustments.map((entry) => `<tr><td>${escapeXml(`${entry.id} ${CT_CATEGORIES[entry.category].label}`)}</td><td>${escapeXml(entry.reference)}</td><td>${escapeXml(entry.workpaper)}</td><td class="n">${entry.direction === 'DEDUCT' ? '(' : ''}${grouped(entry.amountMinor, 2)}${entry.direction === 'DEDUCT' ? ')' : ''}</td></tr>`).join('')}</table>`
      : '',
    '<h2>Profits chargeable to corporation tax</h2>',
    '<table>',
    row('Net trading profits (rounded down to whole pounds)', money('ct-comp:NetTradingProfits', 'company-dur', figures.chargeableMinor, 0)),
    row('Profits before other deductions and reliefs', money('ct-comp:ProfitsBeforeOtherDeductionsAndReliefs', 'company-dur', figures.chargeableMinor, 0)),
    row('Profits before qualifying donations and group relief', money('ct-comp:ProfitsBeforeChargesAndGroupRelief', 'company-dur', figures.chargeableMinor, 0)),
    row('Total profits chargeable to corporation tax', money('ct-comp:TotalProfitsChargeableToCorporationTax', 'company-dur', figures.chargeableMinor, 0)),
    '</table>',
    '<h2>Corporation tax</h2>',
    '<table>',
    row('Number of associated companies in this period', `<ix:nonFraction name="ct-comp:NumberOfAssociatedCompaniesInThisPeriod" contextRef="company-dur" unitRef="pure" decimals="0">${figures.associatedCompanies}</ix:nonFraction>`),
    ...yearRows,
    figures.marginalReliefMinor > 0 ? row('Less: marginal relief', `(${grouped(figures.marginalReliefMinor, 2)})`) : '',
    row('Corporation tax chargeable', money('ct-comp:CorporationTaxChargeable', 'company-dur', figures.taxPayableMinor, 2)),
    row('Tax chargeable', money('ct-comp:TaxChargeable', 'company-dur', figures.taxPayableMinor, 2)),
    row('Tax payable', money('ct-comp:TaxPayable', 'company-dur', figures.taxPayableMinor, 2)),
    '</table>',
    '</body></html>',
  ].join('\n');
}

/**
 * The structural check run on the computation before it is kept and again
 * before it is filed: everything `validateIxbrl` checks of the accounts, and
 * what HMRC checks of a computation against the return — the accepted entry
 * point, every context dimensioned by business type, the tax reference and
 * period end the return states (HMRC error 1607), and no script.
 */
export function validateComputation(xml: string, expect: { companyNumber: string; utr: string; periodEnd: string; taxonomy: CtCompTaxonomy }) {
  const check = validateIxbrl(xml, { required: CT_COMP_REQUIRED_FACTS, companyNumber: expect.companyNumber });
  const problems = [...check.problems];
  if (check.schemaRef && check.schemaRef !== expect.taxonomy.entryPoint) problems.push(`The computation refers to ${check.schemaRef}, not the entry point HMRC accepts for this period (${expect.taxonomy.entryPoint}).`);
  if (/<script/i.test(xml)) problems.push('The computation carries a script; HMRC refuses one.');
  try {
    const root = parseXml(xml, { maxChars: 5_000_000, maxNodes: 200_000 });
    const all: XmlElement[] = [];
    const walk = (node: XmlElement) => {
      all.push(node);
      for (const entry of childElements(node)) walk(entry);
    };
    walk(root);
    for (const context of all.filter((node) => node.local === 'context')) {
      const dimensioned = all.some((node) => node.local === 'explicitMember' && attr(node, 'dimension') === 'ct-comp:BusinessTypeDimension' && node.parent?.parent?.parent === context);
      if (!dimensioned) problems.push(`Context ${attr(context, 'id') ?? '?'} has no business type, which every computation fact needs.`);
    }
    const fact = (name: string) => all.find((node) => node.local === 'nonNumeric' && attr(node, 'name') === name);
    const reference = fact('ct-comp:TaxReference');
    if (reference && textOf(reference).trim() !== expect.utr) problems.push('The computation’s tax reference is not the UTR the return is filed under.');
    const end = fact('ct-comp:EndOfPeriodCoveredByReturn');
    if (end && textOf(end).trim() !== longDate(expect.periodEnd)) problems.push('The computation’s period end is not the return’s.');
  } catch {
    // Not well-formed: validateIxbrl has said so.
  }
  return { ...check, valid: problems.length === 0, problems };
}

// ------------------------------------------------------------------ the return

export type Ct600BodyInput = {
  utr: string;
  periodStart: string;
  periodEnd: string;
  companyName: string;
  companyNumber: string;
  capacity: string;
  figures: Ct600Figures;
  declaration: { name: string; status: string };
  computation: { filename: string; bytes: Buffer };
  accounts: { filename: string; bytes: Buffer };
};

/** The CT600 document, with the IRmark for the transport to fill. Pure: the same return gives the same document. */
export function ct600Body(input: Ct600BodyInput): string {
  const { figures } = input;
  const p = wholePounds(figures.chargeableMinor);
  const relief = figures.smallOrMarginal || figures.associatedCompanies > 0;
  const chargeable = figures.years.length
    ? [
        '<CorporationTaxChargeable>',
        relief ? `<AssociatedCompanies>${element('ThisPeriod', figures.associatedCompanies)}${figures.smallOrMarginal ? '<StartingOrSmallCompaniesRate>yes</StartingOrSmallCompaniesRate>' : ''}</AssociatedCompanies>` : '',
        ...figures.years.map((year, index) => `<${index === 0 ? 'FinancialYearOne' : 'FinancialYearTwo'}>${element('Year', year.financialYear)}<Details>${element('Profit', wholePounds(year.profitMinor))}${element('TaxRate', `${year.ratePercent}.00`)}${element('Tax', poundsAndPence(year.taxMinor))}</Details></${index === 0 ? 'FinancialYearOne' : 'FinancialYearTwo'}>`),
        '</CorporationTaxChargeable>',
        element('CorporationTax', poundsAndPence(figures.corporationTaxMinor)),
        figures.marginalReliefMinor > 0 ? element('MarginalReliefForRingFenceTrades', poundsAndPence(figures.marginalReliefMinor)) : '',
      ].join('')
    : '';
  const payable = poundsAndPence(figures.taxPayableMinor);
  const encoded = (file: { filename: string; bytes: Buffer }) => `<Instance><EncodedInlineXBRLDocument Filename="${escapeXml(file.filename)}">${file.bytes.toString('base64')}</EncodedInlineXBRLDocument></Instance>`;
  return [
    `<IRenvelope xmlns="${CT_NAMESPACE}">`,
    '<IRheader>',
    `<Keys><Key Type="UTR">${escapeXml(input.utr)}</Key></Keys>`,
    element('PeriodEnd', input.periodEnd),
    '<DefaultCurrency>GBP</DefaultCurrency>',
    `<Manifest><Contains><Reference>${element('Namespace', CT_NAMESPACE)}${element('SchemaVersion', SCHEMA_VERSION)}<TopElementName>CompanyTaxReturn</TopElementName></Reference></Contains></Manifest>`,
    IRMARK_PLACEHOLDER,
    element('Sender', input.capacity),
    '</IRheader>',
    '<CompanyTaxReturn ReturnType="new">',
    `<CompanyInformation>${element('CompanyName', input.companyName)}${element('RegistrationNumber', input.companyNumber)}${element('Reference', input.utr)}${element('CompanyType', COMPANY_TYPE)}<PeriodCovered>${element('From', input.periodStart)}${element('To', input.periodEnd)}</PeriodCovered></CompanyInformation>`,
    '<ReturnInfoSummary><Accounts><ThisPeriodAccounts>yes</ThisPeriodAccounts></Accounts><Computations><ThisPeriodComputations>yes</ThisPeriodComputations></Computations></ReturnInfoSummary>',
    `<Turnover>${element('Total', wholePounds(figures.turnoverMinor))}</Turnover>`,
    '<CompanyTaxCalculation>',
    `<Income><Trading>${element('Profits', p)}${element('NetProfits', p)}</Trading></Income>`,
    element('ProfitsBeforeOtherDeductions', p),
    `<ChargesAndReliefs>${element('ProfitsBeforeDonationsAndGroupRelief', p)}</ChargesAndReliefs>`,
    element('ChargeableProfits', p),
    chargeable,
    element('NetCorporationTaxChargeable', payable),
    '</CompanyTaxCalculation>',
    '<CalculationOfTaxOutstandingOrOverpaid>',
    figures.taxPayableMinor > 0 ? element('NetCorporationTaxLiability', payable) : '',
    element('TaxChargeable', payable),
    element('TaxPayable', payable),
    '</CalculationOfTaxOutstandingOrOverpaid>',
    `<Declaration><AcceptDeclaration>yes</AcceptDeclaration>${element('Name', input.declaration.name)}${element('Status', input.declaration.status)}</Declaration>`,
    // The schema puts the computation before the accounts.
    `<AttachedFiles><XBRLsubmission><Computation>${encoded(input.computation)}</Computation><Accounts>${encoded(input.accounts)}</Accounts></XBRLsubmission></AttachedFiles>`,
    '</CompanyTaxReturn>',
    '</IRenvelope>',
  ].join('');
}

// ------------------------------------------------------------------ the filing

export type Ct600Filing = OnlineFiling & {
  computationId: string;
  periodStart: string;
  periodEnd: string;
  /** The approved computation's hash it was prepared from. */
  computationHash: string;
  packId: string;
  packManifestHash: string;
  registrationId: string;
  utrMasked: string;
  companyName: string;
  companyNumber: string;
  tradeDescription: string;
  figures: Ct600Figures;
  accounts: { sha256: string; filename: string; format: AccountsFormat; bytes: number };
  computationIxbrl: { sha256: string; filename: string; bytes: number; evidenceId: string; taxonomy: string; entryPoint: string; facts: number; contexts: number };
  preparedBy: string;
  preparedAt: string;
};

type Store = { fetch(tenantId: string, hash: string): Promise<{ bytes: Buffer; contentType: string }>; store(tenantId: string, hash: string, bytes: Buffer, contentType: string): Promise<unknown> };

const sha256Of = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
/** The schema's own limits on the company's and the signatory's names: 2 to 56 characters, none of £ $ # ~ €. */
const SCHEMA_NAME = /^[^£$#~€]{2,56}$/;

/** HMRC's answer (or the channel's failure) on the record, named by what it was. */
const answered = (ctx: EngineContext) => (what: string, next: Ct600Filing, reason: string) =>
  write(ctx, { eventType: 'FINANCE_CT600_ANSWERED', entity: entityOf(ctx, CT600_FILING, next.id), nextState: next, reason: `${what}: ${reason}` });

function computationOrFail(ctx: EngineContext, computationId: string): CtComputation {
  const computation = stateOf<CtComputation>(ctx, CT_COMPUTATION, computationId);
  if (!computation) throw new NotFoundError('No corporation tax computation of this company has that id.');
  return computation;
}

function filingOrFail(ctx: EngineContext, computation: CtComputation): Ct600Filing & { version: number } {
  const filing = stateOf<Ct600Filing>(ctx, CT600_FILING, ct600Id(computation.periodEnd));
  if (!filing || filing.computationId !== computation.id) throw new NotFoundError('The CT600 for this computation has not been prepared for HMRC.');
  return filing;
}

/** The statutory pack of the same period, approved by a director, whose accounts were generated here. */
function approvedPack(ctx: EngineContext, computation: CtComputation): StatutoryPack {
  const packs = states<StatutoryPack>(ctx, PACK).filter((entry) => entry.status !== 'SUPERSEDED' && entry.yearStart === computation.periodStart && entry.yearEnd === computation.periodEnd);
  const pack = packs.sort((a, b) => b.edition - a.edition)[0];
  if (!pack) throw new DomainError('FINANCE_CT600_NO_ACCOUNTS', `No statutory pack covers ${computation.periodStart} to ${computation.periodEnd}. The return attaches the accounts for the same period: generate the pack, its accounts in iXBRL, and have a director approve it.`, 409);
  if ((pack.status !== 'DIRECTOR_APPROVED' && pack.status !== 'FILING_READY') || pack.directorApproval?.hash !== pack.manifestHash) throw new DomainError('FINANCE_CT600_NO_ACCOUNTS', `The statutory pack for the period (${pack.id}) is ${pack.status.toLowerCase().replace(/_/g, ' ')}: the accounts attached to the return are those a director approved.`, 409);
  if (!pack.accounts) throw new DomainError('FINANCE_CT600_NO_ACCOUNTS', 'The pack’s accounts were not generated here, so CONSTRUX does not hold them in iXBRL to attach. Generate them here, or file the return outside CONSTRUX.', 409);
  return pack;
}

function companyFor(ctx: EngineContext) {
  const settings = requireSettings(ctx);
  if (settings.registrationType === 'SOLE_TRADER' || settings.registrationType === 'PARTNERSHIP' || settings.registrationType === 'LLP' || !settings.companyNumber) throw new DomainError('FINANCE_CT_NOT_A_COMPANY', 'A Company Tax Return is a company’s; these books are not a company’s.', 409);
  if (!SCHEMA_NAME.test(settings.legalName)) throw new DomainError('FINANCE_CT600_NOT_FILEABLE', 'HMRC’s return takes the company’s name in 2 to 56 characters with none of £ $ # ~ €; this company’s registered name does not fit. File the return outside CONSTRUX.', 409);
  return { companyName: settings.legalName, companyNumber: settings.companyNumber };
}

function utrFor(ctx: EngineContext, periodEnd: string) {
  const registration = registrationOn(ctx, 'CORPORATION_TAX', periodEnd);
  if (!registration || registration.status !== 'VERIFIED') throw new DomainError('FINANCE_CT600_NO_UTR', 'No verified corporation tax registration covers the period. Record the company’s UTR, from HMRC’s letter, as its corporation tax registration, and have a second person verify it.', 409);
  return { registration, utr: unseal(ctx.tenantId, stateOf<{ sealedReference: string }>(ctx, REGISTRATION, registration.id)!.sealedReference) };
}

const refuse = (problems: string[]) => new DomainError('FINANCE_CT600_NOT_FILEABLE', problems.join(' '), 409, problems.map((message) => ({ field: 'computation', message })));

/**
 * Prepare the CT600 for HMRC from the approved computation read: the tax
 * function or finance controller. The computation in iXBRL is generated,
 * checked and kept; the accounts are checked against the pack's hash.
 */
export async function prepareCt600(ctx: EngineContext, computationId: string, input: { contentHash: string; tradeDescription: string; partnerInFirm: boolean }, store: Store): Promise<Ct600Filing> {
  guard(ctx, 'C');
  personOnly(ctx, 'Preparing a Company Tax Return for HMRC');
  requireFunction(ctx, ['TAX', 'CONTROLLER'], 'Preparing a Company Tax Return for HMRC');
  const computation = computationOrFail(ctx, computationId);
  if (computation.status === 'SUBMITTED') throw new DomainError('FINANCE_CT_ALREADY_FILED', 'The return for this period is already submitted. An amended return is not filed from here: amend it with HMRC and record it.', 409);
  if (computation.status !== 'APPROVED') throw new DomainError('FINANCE_CT_STATE', 'A return is filed from an approved computation.', 409);
  if (input.contentHash !== computation.contentHash) throw new DomainError('FINANCE_STALE_DECISION', 'The computation changed after you read it. Reload it and check it again.', 409);
  const tradeDescription = text(input.tradeDescription, 'tradeDescription', 3, 120);
  if (typeof input.partnerInFirm !== 'boolean') throw new DomainError('FIELD_INVALID', 'Say whether the company is a partner in a firm: HMRC’s computation states it.', 422, [{ field: 'partnerInFirm', message: 'required' }]);
  if (input.partnerInFirm) throw refuse(['A company that is a partner in a firm is taxed on its share of the firm’s profits, which this computation does not work out: file the return outside CONSTRUX.']);
  const current = stateOf<Ct600Filing>(ctx, CT600_FILING, ct600Id(computation.periodEnd));
  if (current && (current.status === 'PENDING' || current.status === 'UNANSWERED')) throw new DomainError('FINANCE_CT600_IN_FLIGHT', 'This return is with HMRC and HMRC has not answered yet. Check HMRC’s answer first.', 409);
  if (current?.status === 'ACCEPTED') throw new DomainError('FINANCE_CT_ALREADY_FILED', 'HMRC has accepted the return for this period.', 409);
  const taxonomy = ctCompTaxonomyFor(computation.periodEnd);
  if (!taxonomy) throw new DomainError('FINANCE_CT600_TAXONOMY_UNCONFIRMED', TAXONOMY_UNCONFIRMED, 409);
  const turnoverMinor = profitAndLoss(ctx, { from: computation.periodStart, to: computation.periodEnd }).summary.turnoverMinor;
  const { figures, problems } = ct600Figures(computation, turnoverMinor);
  if (!figures) throw refuse(problems);
  const company = companyFor(ctx);
  const { registration, utr } = utrFor(ctx, computation.periodEnd);
  const pack = approvedPack(ctx, computation);
  const accounts = await accountsIxbrl(ctx, store, pack.id);
  const accountsCheck = validateIxbrl(accounts.bytes.toString('utf8'), { format: accounts.format, companyNumber: company.companyNumber });
  if (!accountsCheck.valid) throw refuse([`The accounts for the period fail their check: ${accountsCheck.problems.slice(0, 3).join(' ')}`]);
  const document = computationDocument({ ...company, utr, periodStart: computation.periodStart, periodEnd: computation.periodEnd, tradeDescription, profitBeforeTaxMinor: computation.profitBeforeTaxMinor, adjustments: computation.adjustments, figures, taxonomy });
  const check = validateComputation(document, { companyNumber: company.companyNumber, utr, periodEnd: computation.periodEnd, taxonomy });
  if (!check.valid) throw new DomainError('FINANCE_IXBRL_INVALID', `The generated computation failed its own check, so nothing is kept: ${check.problems.slice(0, 5).join(' ')}`, 500);
  const bytes = Buffer.from(document, 'utf8');
  const sha256 = sha256Of(bytes);
  const filename = `${company.companyNumber}-${computation.periodEnd}-computation.xhtml`;
  // The file is held before the filing points at it.
  await store.store(ctx.tenantId, evidenceAddress(sha256), bytes, 'application/xhtml+xml');
  const evidence = registerEvidence(ctx, { type: 'CT_COMPUTATION_IXBRL', hash: evidenceAddress(sha256), description: `Corporation tax computation in iXBRL — ${filename}`, linkedEntities: [entityOf(ctx, CT_COMPUTATION, computation.id)] });
  const next: Ct600Filing = {
    id: ct600Id(computation.periodEnd),
    label: `CT600 for ${computation.periodStart} to ${computation.periodEnd}`,
    status: 'PREPARED',
    computationId: computation.id,
    periodStart: computation.periodStart,
    periodEnd: computation.periodEnd,
    computationHash: computation.contentHash,
    packId: pack.id,
    packManifestHash: pack.manifestHash,
    registrationId: registration.id,
    utrMasked: registration.masked,
    ...company,
    tradeDescription,
    figures,
    accounts: { sha256: accounts.sha256, filename: accounts.filename, format: accounts.format, bytes: accounts.bytes.length },
    computationIxbrl: { sha256, filename, bytes: bytes.length, evidenceId: evidence.refId, taxonomy: taxonomy.name, entryPoint: taxonomy.entryPoint, facts: check.facts, contexts: check.contexts },
    preparedBy: ctx.auth.actorId,
    preparedAt: nowIso(),
    attempts: current?.attempts ?? [],
  };
  write(ctx, { eventType: 'FINANCE_CT600_PREPARED', entity: entityOf(ctx, CT600_FILING, next.id), nextState: next, reason: `${next.label}: prepared for HMRC from computation revision ${computation.revision}, tax ${figures.taxPayableMinor}` });
  return next;
}

/** Record HMRC's answer on the filing, and — on a live acceptance — the computation as submitted with HMRC's receipt. */
function recordOutcome(ctx: EngineContext, filing: Ct600Filing, outcome: GovTalkOutcome, environment: string): Ct600Filing {
  const settled = settleOutcome(ctx, filing, outcome, environment, answered(ctx));
  if (settled.status === 'ACCEPTED') {
    const at = settled.attempts.at(-1)!.at;
    recordCtFiledOnline(ctx, filing.computationId, { submittedOn: acceptedOn(outcome, at), receiptReference: `HMRC ${outcome.correlationId}`, at });
  }
  return settled;
}

/**
 * Submit the prepared CT600: a director who did not prepare it, accepting
 * HMRC's declaration in their own name. Everything it was prepared from is
 * checked again first. HMRC's answer is recorded whatever it is; a refusal is
 * then returned as one, with HMRC's errors.
 */
export async function submitCt600(ctx: EngineContext, computationId: string, input: { contentHash: string; declarationAccepted: boolean }, people: readonly Person[], store: Store): Promise<Ct600Filing> {
  guard(ctx, 'A');
  personOnly(ctx, 'Submitting a Company Tax Return to HMRC');
  requireFunction(ctx, 'DIRECTOR', 'Submitting a Company Tax Return to HMRC');
  const options = govTalkOptions();
  if (!govTalkConfigured(options)) throw new DomainError('HMRC_FILING_OFF', hmrcFilingView(ctx).reason ?? 'Filing with HMRC is off on this deployment.', 409);
  const computation = computationOrFail(ctx, computationId);
  const filing = filingOrFail(ctx, computation);
  if (filing.status !== 'PREPARED') {
    throw new DomainError(
      'FINANCE_CT600_STATE',
      filing.status === 'ACCEPTED'
        ? 'HMRC has accepted this return.'
        : filing.status === 'PENDING' || filing.status === 'UNANSWERED'
          ? 'This return is with HMRC and HMRC has not answered yet. Check HMRC’s answer first.'
          : 'Prepare the return again before it is sent again.',
      409,
    );
  }
  independent(ctx, filing.preparedBy, 'Submitting a Company Tax Return to HMRC');
  if (computation.status !== 'APPROVED' || input.contentHash !== filing.computationHash || computation.contentHash !== filing.computationHash) throw new DomainError('FINANCE_STALE_DECISION', 'The computation changed after the return was prepared. Prepare the return again on the approved computation as it is now.', 409);
  if (input.declarationAccepted !== true) throw new DomainError('FIELD_INVALID', 'Accept HMRC’s declaration: the return is made in your name.', 422, [{ field: 'declarationAccepted', message: 'required' }]);
  const signatory = people.find((person) => person.id === ctx.auth.actorId)?.name.trim() ?? '';
  if (!SCHEMA_NAME.test(signatory)) throw new DomainError('FINANCE_CT600_NOT_FILEABLE', 'HMRC’s declaration takes the signatory’s name in 2 to 56 characters with none of £ $ # ~ €; your name on this platform does not fit.', 409);
  const company = companyFor(ctx);
  if (company.companyName !== filing.companyName || company.companyNumber !== filing.companyNumber) throw new DomainError('FINANCE_STALE_DECISION', 'The company’s name or number changed after the return was prepared. Prepare it again.', 409);
  const { registration, utr } = utrFor(ctx, computation.periodEnd);
  if (registration.id !== filing.registrationId) throw new DomainError('FINANCE_STALE_DECISION', 'The corporation tax registration changed after the return was prepared. Prepare it again.', 409);
  const pack = approvedPack(ctx, computation);
  if (pack.id !== filing.packId || pack.manifestHash !== filing.packManifestHash) throw new DomainError('FINANCE_STALE_DECISION', 'The statutory pack for the period changed after the return was prepared. Prepare it again on the pack as approved now.', 409);
  const accounts = await accountsIxbrl(ctx, store, pack.id);
  if (accounts.sha256 !== filing.accounts.sha256) throw new DomainError('FINANCE_STALE_DECISION', 'The accounts changed after the return was prepared. Prepare it again.', 409);
  const held = await store.fetch(ctx.tenantId, evidenceAddress(filing.computationIxbrl.sha256));
  if (sha256Of(held.bytes) !== filing.computationIxbrl.sha256) throw new DomainError('FINANCE_ACCOUNTS_ALTERED', 'The computation file held does not match the hash it was prepared with. Nothing is filed from it.', 500);
  const sender = openHmrcSender(ctx);
  const body = ct600Body({
    utr,
    periodStart: computation.periodStart,
    periodEnd: computation.periodEnd,
    ...company,
    capacity: sender.capacity,
    figures: filing.figures,
    declaration: { name: signatory, status: SIGNATORY_STATUS },
    computation: { filename: filing.computationIxbrl.filename, bytes: held.bytes },
    accounts: { filename: accounts.filename, bytes: accounts.bytes },
  });
  const document = { messageClass: CT600_CLASS, keys: [{ type: 'UTR', value: utr }], body, sender: { senderId: sender.senderId, password: sender.password } };
  // The submission is on the record before anything leaves: if the answer is
  // lost, the TransactionID is what finds it at HMRC instead of sending twice.
  const outcome = await sendToHmrc(ctx, filing, document, options, {
    sent: (next) => write(ctx, { eventType: 'FINANCE_CT600_SENT', entity: entityOf(ctx, CT600_FILING, next.id), nextState: next, reason: `${filing.label}: sent to ${options.environment === 'live' ? 'HMRC' : `HMRC (${options.environment})`}, HMRC’s declaration accepted by ${signatory} (${SIGNATORY_STATUS})` }),
    answered: answered(ctx),
  });
  return refuseRejected(recordOutcome(ctx, stateOf<Ct600Filing>(ctx, CT600_FILING, filing.id)!, outcome, options.environment), 'the return');
}

/**
 * Ask HMRC for its answer to a CT600 sent from here: polled where HMRC
 * acknowledged it (not before the interval it gave), found by its
 * TransactionID where the answer to the submission itself was lost.
 */
export async function checkCt600(ctx: EngineContext, computationId: string): Promise<Ct600Filing> {
  guard(ctx, 'U');
  personOnly(ctx, 'Asking HMRC for its answer');
  requireFunction(ctx, ['DIRECTOR', 'TAX', 'CONTROLLER'], 'Asking HMRC for its answer');
  const filing = filingOrFail(ctx, computationOrFail(ctx, computationId));
  if ((filing.status !== 'PENDING' && filing.status !== 'UNANSWERED') || !filing.inFlight) throw new DomainError('FINANCE_CT600_STATE', 'Nothing is waiting for HMRC’s answer on this return.', 409);
  const options = govTalkOptions();
  if (!govTalkConfigured(options)) throw new DomainError('HMRC_FILING_OFF', hmrcFilingView(ctx).reason ?? 'Filing with HMRC is off on this deployment.', 409);
  const asked = await askHmrc(ctx, filing, options, {
    stateCode: 'FINANCE_CT600_STATE',
    sender: () => {
      const sender = openHmrcSender(ctx);
      return { senderId: sender.senderId, password: sender.password };
    },
    answered: answered(ctx),
  });
  if (asked.kind !== 'ANSWER') return asked.filing;
  return refuseRejected(recordOutcome(ctx, filing, asked.outcome, asked.environment), 'the return');
}

/** The computation generated for a prepared CT600, read back and checked against its hash. */
export async function ct600ComputationFile(ctx: EngineContext, computationId: string, store: Pick<Store, 'fetch'>): Promise<{ bytes: Buffer; filename: string }> {
  guardRead(ctx);
  const filing = filingOrFail(ctx, computationOrFail(ctx, computationId));
  const held = await store.fetch(ctx.tenantId, evidenceAddress(filing.computationIxbrl.sha256));
  if (sha256Of(held.bytes) !== filing.computationIxbrl.sha256) throw new DomainError('FINANCE_ACCOUNTS_ALTERED', 'The computation file held does not match the hash on the filing.', 500);
  return { bytes: held.bytes, filename: filing.computationIxbrl.filename };
}

export { CT600_DECLARATION };
