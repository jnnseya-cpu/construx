/**
 * The Financial Control Centre's metric catalogue — the one place a metric is
 * defined.
 *
 * Every figure the centre shows is named here once: what it measures, the unit,
 * how it rolls up from projects to portfolios to the business, which way is
 * better, the formula in words, the starter threshold an account may override,
 * the calculation version a snapshot freezes it under, and the levels it is
 * shown at. The lenses compute values; the engine rolls them up; the judge below
 * colours them. Nothing else decides any of those things.
 *
 * Roll-up is never an average of ratios. A ratio is carried as its numerator and
 * denominator and recomputed from their sums; peak funding is recomputed on the
 * combined weekly curve, because the peak of the sum is not the sum of the
 * peaks; a loss test is the summed loss over the business's loss-absorbing
 * capital; a WORST metric is the worst project's reading.
 */

export const LEVELS = ['PROJECT', 'PORTFOLIO', 'BUSINESS'] as const;
export type Level = (typeof LEVELS)[number];

export const LENSES = [
  'working_capital',
  'cash_collection',
  'profitability',
  'bonding',
  'contractual_risk',
  'prelims',
  'unbillable_time',
  'future_liabilities',
] as const;
export type LensKey = (typeof LENSES)[number];

export type Unit = 'minor' | 'pct' | 'days' | 'weeks' | 'count' | 'hours' | 'ratio';
export type Rollup = 'SUM' | 'RATIO' | 'RECOMPUTE_CURVE' | 'COUNT' | 'LOSS_TEST' | 'WORST' | 'NONE';
export type Direction = 'lower_is_better' | 'higher_is_better' | 'band' | 'trend';
export type Rag = 'GREEN' | 'AMBER' | 'RED';

/** A threshold bound read from the scope rather than fixed: the tender margin, the payment policy, the cash floor. */
export const THRESHOLD_REFS = ['tenderMarginPercent', 'supplierPaymentDays', 'cashFloorMinor', 'riskProfitFloorPercent'] as const;
export type ThresholdRef = (typeof THRESHOLD_REFS)[number];
export type Bound = number | null | { ref: ThresholdRef };

/**
 * `lower_is_better`: green at or below `green`, amber at or below `amber`, red above.
 * `higher_is_better`: green at or above `green`, amber at or above `amber`, red below.
 * A null `amber` means the metric never goes red: past green it is amber.
 * `band`: green from `green` to `upper` inclusive, amber outside it.
 */
export type Threshold = { green: Bound; amber: Bound; upper?: number };

export type MetricDef = {
  id: string;
  lens: LensKey;
  key: string;
  label: string;
  unit: Unit;
  rollup: Rollup;
  direction: Direction;
  formula: string;
  starter: Threshold | null;
  calcVersion: number;
  levels: readonly Level[];
  /** Measured and nothing to report (no breach in the horizon) reads green rather than uncoloured. */
  absentIsGreen?: true;
};

const ALL: readonly Level[] = ['PROJECT', 'PORTFOLIO', 'BUSINESS'];
const BUSINESS: readonly Level[] = ['BUSINESS'];
const ABOVE: readonly Level[] = ['PORTFOLIO', 'BUSINESS'];

const m = (def: Omit<MetricDef, 'calcVersion'> & { calcVersion?: number }): MetricDef => ({ calcVersion: 1, ...def });

export const METRICS: readonly MetricDef[] = [
  // --- Working capital ---------------------------------------------------------------
  m({ id: 'wc.peak_funding_minor', lens: 'working_capital', key: 'peak_funding_minor', label: 'Peak funding requirement (13 weeks)', unit: 'minor', rollup: 'RECOMPUTE_CURVE', direction: 'trend', formula: 'The deepest the cumulative weekly project net falls below zero over the next 13 weeks, starting from zero. Recomputed on the combined curve at portfolio and business level.', starter: null, levels: ALL }),
  m({ id: 'wc.peak_funding_pct', lens: 'working_capital', key: 'peak_funding_pct', label: 'Peak funding as a share of funding capacity', unit: 'pct', rollup: 'RECOMPUTE_CURVE', direction: 'lower_is_better', formula: 'Peak funding requirement ÷ the funding pool left (approved funding capacity less reservations) × 100.', starter: { green: 30, amber: 40 }, levels: ALL }),
  m({ id: 'wc.cash_floor_minor', lens: 'working_capital', key: 'cash_floor_minor', label: 'Lowest weekly closing cash (13 weeks)', unit: 'minor', rollup: 'NONE', direction: 'higher_is_better', formula: 'Opening cash plus every forecast movement and the weekly fixed overhead, at its lowest weekly close. Green at or above the cash floor (cash floor weeks × weekly fixed cost), amber above zero, red below.', starter: { green: { ref: 'cashFloorMinor' }, amber: 0 }, levels: BUSINESS }),
  m({ id: 'wc.weeks_of_cover', lens: 'working_capital', key: 'weeks_of_cover', label: 'Weeks of fixed-cost cover', unit: 'weeks', rollup: 'NONE', direction: 'higher_is_better', formula: '(Cash less cash restricted against bonds) ÷ weekly fixed cost, where weekly fixed cost = fixed overhead a month × 12 ÷ 52.', starter: { green: 8, amber: 4 }, levels: BUSINESS }),
  m({ id: 'wc.funding_gap_week', lens: 'working_capital', key: 'funding_gap_week', label: 'First week below the cash floor', unit: 'weeks', rollup: 'NONE', direction: 'higher_is_better', formula: 'The first week in the 13-week horizon whose closing cash falls below the cash floor. None in the horizon is green; red within 6 weeks.', starter: { green: 14, amber: 7 }, levels: BUSINESS, absentIsGreen: true }),
  m({ id: 'wc.net_working_capital_minor', lens: 'working_capital', key: 'net_working_capital_minor', label: 'Net working capital to date', unit: 'minor', rollup: 'SUM', direction: 'trend', formula: 'Payments received on upstream certificates less payments made on downstream certificates and settled supplier payables.', starter: null, levels: ALL }),

  // --- Cash collection ---------------------------------------------------------------
  m({ id: 'cash.dso_days', lens: 'cash_collection', key: 'dso_days', label: 'Debtor days (DSO)', unit: 'days', rollup: 'RATIO', direction: 'lower_is_better', formula: 'Certified and unpaid upstream × 90 ÷ certified upstream in the last 90 days.', starter: { green: 35, amber: 45 }, levels: ALL }),
  m({ id: 'cash.aged_61_90_minor', lens: 'cash_collection', key: 'aged_61_90_minor', label: 'Unpaid 61–90 days past the final date', unit: 'minor', rollup: 'SUM', direction: 'lower_is_better', formula: 'Certified upstream sums unpaid 61 to 90 days after the final date for payment.', starter: { green: 0, amber: null }, levels: ALL }),
  m({ id: 'cash.aged_90_plus_minor', lens: 'cash_collection', key: 'aged_90_plus_minor', label: 'Unpaid more than 90 days past the final date', unit: 'minor', rollup: 'SUM', direction: 'lower_is_better', formula: 'Certified upstream sums unpaid more than 90 days after the final date for payment.', starter: { green: 0, amber: 0 }, levels: ALL }),
  m({ id: 'cash.applied_certified_gap_pct', lens: 'cash_collection', key: 'applied_certified_gap_pct', label: 'Applied-to-certified gap', unit: 'pct', rollup: 'RATIO', direction: 'lower_is_better', formula: 'Σ(applied − certified) ÷ Σ applied × 100, over upstream certificates.', starter: { green: 10, amber: 20 }, levels: ALL }),
  m({ id: 'cash.valuation_to_cash_days', lens: 'cash_collection', key: 'valuation_to_cash_days', label: 'Valuation to cash', unit: 'days', rollup: 'RATIO', direction: 'trend', formula: 'Σ days from the valuation date (period end) to the last payment ÷ the number of fully paid upstream certificates.', starter: null, levels: ALL }),
  m({ id: 'cash.dpo_days', lens: 'cash_collection', key: 'dpo_days', label: 'Creditor days (DPO)', unit: 'days', rollup: 'RATIO', direction: 'lower_is_better', formula: '(Open supplier payables + unpaid downstream certificates) × 90 ÷ purchases approved or certified in the last 90 days. Green and amber up to the supplier payment policy; red beyond it.', starter: { green: { ref: 'supplierPaymentDays' }, amber: { ref: 'supplierPaymentDays' } }, levels: ALL }),
  m({ id: 'cash.retention_receivable_minor', lens: 'cash_collection', key: 'retention_receivable_minor', label: 'Retention receivable', unit: 'minor', rollup: 'SUM', direction: 'trend', formula: 'Retention withheld on upstream certificates less retention released.', starter: null, levels: ALL }),
  m({ id: 'cash.retention_undated_count', lens: 'cash_collection', key: 'retention_undated_count', label: 'Retention outstanding with no release date', unit: 'count', rollup: 'COUNT', direction: 'lower_is_better', formula: 'Contracts whose retention is outstanding with a tranche that has no date it falls due.', starter: { green: 0, amber: 0 }, levels: ALL }),

  // --- Profitability -----------------------------------------------------------------
  m({ id: 'profit.forecast_final_cost_minor', lens: 'profitability', key: 'forecast_final_cost_minor', label: 'Forecast final cost', unit: 'minor', rollup: 'SUM', direction: 'trend', formula: 'The cost-to-complete final cost: posted + accrued + remaining orders + uncommitted + time charges + residual risk.', starter: null, levels: ALL }),
  m({ id: 'profit.ctc_stale_count', lens: 'profitability', key: 'ctc_stale_count', label: 'Cost forecasts missing or stale', unit: 'count', rollup: 'COUNT', direction: 'lower_is_better', formula: 'Projects with no cost-to-complete forecast, or one recorded more than the stale-forecast days ago.', starter: { green: 0, amber: null }, levels: ALL }),
  m({ id: 'profit.forecast_margin_pct', lens: 'profitability', key: 'forecast_margin_pct', label: 'Forecast margin', unit: 'pct', rollup: 'RATIO', direction: 'higher_is_better', formula: '(Forecast final value − forecast final cost) ÷ forecast final value × 100. Value is the reported forecast, else the contract value. Amber below the tender margin, red below zero. In the actual scenario: (certified to date − cost to date) ÷ certified to date.', starter: { green: { ref: 'tenderMarginPercent' }, amber: 0 }, levels: ALL }),
  m({ id: 'profit.tender_margin_pct', lens: 'profitability', key: 'tender_margin_pct', label: 'Tender margin', unit: 'pct', rollup: 'RATIO', direction: 'trend', formula: 'The approved budget’s tender margin, else the offered margin; rolled up weighted by value.', starter: null, levels: ALL }),
  m({ id: 'profit.margin_fade_pts', lens: 'profitability', key: 'margin_fade_pts', label: 'Margin fade', unit: 'pct', rollup: 'RATIO', direction: 'lower_is_better', formula: '(Tender margin % × value ÷ 100 − forecast profit) ÷ value × 100, in percentage points.', starter: { green: 2, amber: 4 }, levels: ALL }),
  m({ id: 'profit.prelims_build_pct', lens: 'profitability', key: 'prelims_build_pct', label: 'Preliminaries in the price build-up', unit: 'pct', rollup: 'RATIO', direction: 'band', formula: 'Site time-related cost ÷ offered cost base × 100. Green from 10% to 15%.', starter: { green: 10, amber: null, upper: 15 }, levels: ALL }),
  m({ id: 'profit.overhead_build_pct', lens: 'profitability', key: 'overhead_build_pct', label: 'Overhead in the price build-up', unit: 'pct', rollup: 'RATIO', direction: 'higher_is_better', formula: 'Allocated overhead ÷ offered cost base × 100.', starter: { green: 5, amber: null }, levels: ALL }),
  m({ id: 'profit.profit_build_pct', lens: 'profitability', key: 'profit_build_pct', label: 'Profit in the price build-up', unit: 'pct', rollup: 'RATIO', direction: 'higher_is_better', formula: 'Offered margin, rolled up weighted by price. At least 5%, or 8% on a project classed high risk.', starter: { green: { ref: 'riskProfitFloorPercent' }, amber: null }, levels: ALL }),
  m({ id: 'profit.quote_coverage_pct', lens: 'profitability', key: 'quote_coverage_pct', label: 'Material cost covered by valid quotations', unit: 'pct', rollup: 'RATIO', direction: 'higher_is_better', formula: 'Material cost covered by a valid quotation ÷ material cost × 100.', starter: { green: 90, amber: null }, levels: ALL }),
  m({ id: 'profit.thin_quote_packages', lens: 'profitability', key: 'thin_quote_packages', label: 'Packages with fewer than three valid quotations', unit: 'count', rollup: 'COUNT', direction: 'lower_is_better', formula: 'Packages the price relies on with fewer than three quotations that are in date and supported by a document.', starter: { green: 0, amber: null }, levels: ALL }),
  m({ id: 'profit.intercompany_recharge_minor', lens: 'profitability', key: 'intercompany_recharge_minor', label: 'Recharges from sister companies', unit: 'minor', rollup: 'NONE', direction: 'trend', formula: 'Supplier payables approved to companies of the same group, matched by legal name.', starter: null, levels: BUSINESS }),
  m({ id: 'profit.intercompany_rate_check', lens: 'profitability', key: 'intercompany_rate_check', label: 'Recharges within the agreed recharge rate', unit: 'pct', rollup: 'NONE', direction: 'lower_is_better', formula: 'Recharge mark-up over the sister company’s cost ÷ cost × 100, against the recharge rate.', starter: { green: 0, amber: 0 }, levels: BUSINESS }),

  // --- Bonding -----------------------------------------------------------------------
  m({ id: 'bond.headroom_minor', lens: 'bonding', key: 'headroom_minor', label: 'Bonding headroom', unit: 'minor', rollup: 'NONE', direction: 'higher_is_better', formula: 'Bonding facility − facility in use − Σ(pipeline bond × win probability), where a pipeline bond = the ITT performance bond % × the offered price.', starter: { green: 0, amber: 0 }, levels: BUSINESS }),
  m({ id: 'bond.utilisation_pct', lens: 'bonding', key: 'utilisation_pct', label: 'Bonding facility utilisation', unit: 'pct', rollup: 'NONE', direction: 'lower_is_better', formula: 'Facility in use ÷ bonding facility × 100.', starter: { green: 60, amber: 85 }, levels: BUSINESS }),
  m({ id: 'bond.collateral_minor', lens: 'bonding', key: 'collateral_minor', label: 'Cash restricted as bond collateral', unit: 'minor', rollup: 'NONE', direction: 'trend', formula: 'Cash collateral held by issuers against bonds, until its return is recorded.', starter: null, levels: BUSINESS }),
  m({ id: 'bond.terms_no_go_count', lens: 'bonding', key: 'terms_no_go_count', label: 'Bonds on no-go terms', unit: 'count', rollup: 'COUNT', direction: 'lower_is_better', formula: 'Active bonds callable on demand, or above 10% of the contract value.', starter: { green: 0, amber: 0 }, levels: ALL }),
  m({ id: 'bond.expiring_60d_count', lens: 'bonding', key: 'expiring_60d_count', label: 'Bonds expiring within 60 days', unit: 'count', rollup: 'COUNT', direction: 'lower_is_better', formula: 'Active bonds whose expiry falls within 60 days.', starter: { green: 0, amber: null }, levels: ALL }),

  // --- Contractual risk --------------------------------------------------------------
  m({ id: 'risk.no_go_open_count', lens: 'contractual_risk', key: 'no_go_open_count', label: 'No-go terms open', unit: 'count', rollup: 'COUNT', direction: 'lower_is_better', formula: 'Open no-go terms in the contract term register, plus clause-library walk-away findings and severe tender-review rows not yet registered.', starter: { green: 0, amber: 0 }, levels: ALL }),
  m({ id: 'risk.single_project_loss_pct', lens: 'contractual_risk', key: 'single_project_loss_pct', label: 'Credible loss on one project ÷ loss-absorbing capital', unit: 'pct', rollup: 'WORST', direction: 'lower_is_better', formula: 'max(0, −downside profit) where the downside forecast is computable, else the pipeline credible loss, ÷ loss-absorbing capital × 100. Above a project: the worst project.', starter: { green: 20, amber: 20 }, levels: ALL }),
  m({ id: 'risk.portfolio_loss_pct', lens: 'contractual_risk', key: 'portfolio_loss_pct', label: 'Credible losses together ÷ loss-absorbing capital', unit: 'pct', rollup: 'LOSS_TEST', direction: 'lower_is_better', formula: 'Σ credible project losses ÷ loss-absorbing capital × 100.', starter: { green: 50, amber: 50 }, levels: ABOVE }),
  m({ id: 'risk.ld_cap_breach_count', lens: 'contractual_risk', key: 'ld_cap_breach_count', label: 'Contracts with damages uncapped or capped above 10%', unit: 'count', rollup: 'COUNT', direction: 'lower_is_better', formula: 'Executed contracts carrying liquidated damages with no cap, or a cap above 10% of the contract sum.', starter: { green: 0, amber: 0 }, levels: ALL }),
  m({ id: 'risk.notice_compliance_pct', lens: 'contractual_risk', key: 'notice_compliance_pct', label: 'Contract notices served in time', unit: 'pct', rollup: 'RATIO', direction: 'higher_is_better', formula: 'Changes with a contractual notice deadline that was served by it ÷ changes whose deadline has passed or was served × 100.', starter: { green: 100, amber: 100 }, levels: ALL }),
  m({ id: 'risk.variations_at_risk_pct', lens: 'contractual_risk', key: 'variations_at_risk_pct', label: 'Unresolved variations over 30 days old', unit: 'pct', rollup: 'RATIO', direction: 'lower_is_better', formula: 'Submitted and unresolved change value on changes logged more than 30 days ago ÷ contract value × 100.', starter: { green: 5, amber: 5 }, levels: ALL }),

  // --- Preliminaries -----------------------------------------------------------------
  m({ id: 'prelims.unrecovered_minor', lens: 'prelims', key: 'unrecovered_minor', label: 'Preliminaries spent and not recovered', unit: 'minor', rollup: 'SUM', direction: 'trend', formula: 'Σ(spend to date − recovered to date) over preliminary lines.', starter: null, levels: ALL }),
  m({ id: 'prelims.unrecovered_pct', lens: 'prelims', key: 'unrecovered_pct', label: 'Unrecovered as a share of the prelims budget', unit: 'pct', rollup: 'RATIO', direction: 'lower_is_better', formula: 'Σ(spend − recovered) ÷ Σ budget × 100.', starter: { green: 10, amber: 20 }, levels: ALL }),
  m({ id: 'prelims.recovery_rate_pct', lens: 'prelims', key: 'recovery_rate_pct', label: 'Preliminaries recovery rate', unit: 'pct', rollup: 'RATIO', direction: 'higher_is_better', formula: 'Recovered ÷ (budget × min(1, weeks actual ÷ weeks planned)) × 100, on the line’s own recorded weeks.', starter: { green: 90, amber: null }, levels: ALL }),
  m({ id: 'prelims.overrun_weeks', lens: 'prelims', key: 'overrun_weeks', label: 'Preliminary weeks overrun', unit: 'weeks', rollup: 'SUM', direction: 'trend', formula: 'Σ max(0, weeks actual − weeks planned) over time-based lines.', starter: null, levels: ALL }),
  m({ id: 'prelims.overrun_no_eot_count', lens: 'prelims', key: 'overrun_no_eot_count', label: 'Overrunning lines with no extension of time submitted', unit: 'count', rollup: 'COUNT', direction: 'lower_is_better', formula: 'Time-based lines past their planned weeks with no extension of time submitted.', starter: { green: 0, amber: 0 }, levels: ALL }),
  m({ id: 'prelims.eot_cover_pct', lens: 'prelims', key: 'eot_cover_pct', label: 'Overrun covered by extensions submitted', unit: 'pct', rollup: 'RATIO', direction: 'higher_is_better', formula: 'Weekly rate × overrun weeks on lines with an extension submitted ÷ weekly rate × overrun weeks on every overrunning time-based line × 100.', starter: { green: 100, amber: null }, levels: ALL }),

  // --- Unbillable time ---------------------------------------------------------------
  m({ id: 'time.unbillable_minor', lens: 'unbillable_time', key: 'unbillable_minor', label: 'Unbillable time cost (period)', unit: 'minor', rollup: 'SUM', direction: 'trend', formula: 'Hours × the stored cost rate on time with no recovery route, in the period.', starter: null, levels: ALL }),
  m({ id: 'time.unbillable_growth_pct', lens: 'unbillable_time', key: 'unbillable_growth_pct', label: 'Unbillable cost this month against last', unit: 'pct', rollup: 'RATIO', direction: 'lower_is_better', formula: 'Unbillable cost this calendar month ÷ last calendar month × 100. Amber above 125%.', starter: { green: 125, amber: null }, levels: ALL }),
  m({ id: 'time.billable_ratio_pct', lens: 'unbillable_time', key: 'billable_ratio_pct', label: 'Billable share of hours (period)', unit: 'pct', rollup: 'RATIO', direction: 'higher_is_better', formula: 'Billable hours ÷ hours recorded × 100, in the period.', starter: { green: 75, amber: null }, levels: ALL }),
  m({ id: 'time.over_allowance_hours', lens: 'unbillable_time', key: 'over_allowance_hours', label: 'Hours beyond the preliminaries allowance', unit: 'hours', rollup: 'SUM', direction: 'lower_is_better', formula: 'Hours recorded by a role beyond the named-role allowance on the project’s preliminary lines.', starter: { green: 0, amber: null }, levels: ALL }),
  m({ id: 'time.bid_time_vs_cap_pct', lens: 'unbillable_time', key: 'bid_time_vs_cap_pct', label: 'Bid time against the pursuit cap', unit: 'pct', rollup: 'RATIO', direction: 'lower_is_better', formula: 'Time cost on pipeline projects ÷ (offered price × target margin × win probability ÷ pursuit divisor) × 100.', starter: { green: 100, amber: 100 }, levels: ALL }),

  // --- Future liabilities ------------------------------------------------------------
  m({ id: 'liab.weighted_13w_minor', lens: 'future_liabilities', key: 'weighted_13w_minor', label: 'Liabilities due in 13 weeks (weighted)', unit: 'minor', rollup: 'SUM', direction: 'trend', formula: 'Σ amount × probability for liabilities dated within 13 weeks.', starter: null, levels: ALL }),
  m({ id: 'liab.weighted_12m_minor', lens: 'future_liabilities', key: 'weighted_12m_minor', label: 'Liabilities due in 12 months (weighted)', unit: 'minor', rollup: 'SUM', direction: 'trend', formula: 'Σ amount × probability for liabilities dated within 52 weeks.', starter: null, levels: ALL }),
  m({ id: 'liab.gross_minor', lens: 'future_liabilities', key: 'gross_minor', label: 'Liabilities, gross', unit: 'minor', rollup: 'SUM', direction: 'trend', formula: 'Σ every open liability: committed and unpaid, retention payable, provisions, commitments and claims, dated or not.', starter: null, levels: ALL }),
  m({ id: 'liab.claims_pct_lac', lens: 'future_liabilities', key: 'claims_pct_lac', label: 'Claims against loss-absorbing capital', unit: 'pct', rollup: 'LOSS_TEST', direction: 'lower_is_better', formula: 'Σ weighted claims (claim commitments and claim, adjudication provisions) ÷ loss-absorbing capital × 100.', starter: { green: 5, amber: null }, levels: ALL }),
];

export const LENS_DEFS: Record<LensKey, { label: string; headline: Record<Level, string> }> = {
  working_capital: { label: 'Working capital', headline: { PROJECT: 'wc.peak_funding_minor', PORTFOLIO: 'wc.peak_funding_minor', BUSINESS: 'wc.cash_floor_minor' } },
  cash_collection: { label: 'Cash collection', headline: { PROJECT: 'cash.dso_days', PORTFOLIO: 'cash.dso_days', BUSINESS: 'cash.dso_days' } },
  profitability: { label: 'Profitability', headline: { PROJECT: 'profit.forecast_margin_pct', PORTFOLIO: 'profit.forecast_margin_pct', BUSINESS: 'profit.forecast_margin_pct' } },
  bonding: { label: 'Bonding', headline: { PROJECT: 'bond.terms_no_go_count', PORTFOLIO: 'bond.terms_no_go_count', BUSINESS: 'bond.headroom_minor' } },
  contractual_risk: { label: 'Contractual risk', headline: { PROJECT: 'risk.no_go_open_count', PORTFOLIO: 'risk.no_go_open_count', BUSINESS: 'risk.no_go_open_count' } },
  prelims: { label: 'Preliminaries', headline: { PROJECT: 'prelims.unrecovered_minor', PORTFOLIO: 'prelims.unrecovered_minor', BUSINESS: 'prelims.unrecovered_minor' } },
  unbillable_time: { label: 'Unbillable time', headline: { PROJECT: 'time.unbillable_minor', PORTFOLIO: 'time.unbillable_minor', BUSINESS: 'time.unbillable_minor' } },
  future_liabilities: { label: 'Future liabilities', headline: { PROJECT: 'liab.weighted_13w_minor', PORTFOLIO: 'liab.weighted_13w_minor', BUSINESS: 'liab.weighted_13w_minor' } },
};

const BY_ID = new Map(METRICS.map((metric) => [metric.id, metric]));

export function metricDef(id: string): MetricDef | undefined {
  return BY_ID.get(id);
}

export function metricsOf(lens: LensKey, level?: Level): MetricDef[] {
  return METRICS.filter((metric) => metric.lens === lens && (level === undefined || metric.levels.includes(level)));
}

export type ResolvedThreshold = { green: number | null; amber: number | null; upper?: number };

function resolve(bound: Bound, refs: Partial<Record<ThresholdRef, number>>): number | null | undefined {
  if (bound === null) return null;
  if (typeof bound === 'number') return bound;
  const value = refs[bound.ref];
  return value === undefined ? undefined : value;
}

/**
 * The one RAG judge. Every colour the centre shows comes from here.
 *
 * A bound read from the scope (the tender margin, the payment policy) that the
 * scope does not have falls back to the other bound; with neither there is no
 * colour, and the reason says so — never a guessed green.
 */
export function judge(
  def: MetricDef,
  value: number | null,
  threshold: Threshold | null,
  refs: Partial<Record<ThresholdRef, number>> = {},
): { rag: Rag | null; resolved: ResolvedThreshold | null; reason?: string } {
  if (def.direction === 'trend' || threshold === null) return { rag: null, resolved: null };
  let green = resolve(threshold.green, refs);
  let amber = resolve(threshold.amber, refs);
  if (green === undefined && amber === undefined) return { rag: null, resolved: null, reason: 'The threshold is read from a figure this scope does not have.' };
  if (green === undefined) green = amber ?? null;
  if (amber === undefined) amber = green;
  const resolved: ResolvedThreshold = { green, amber, ...(threshold.upper !== undefined ? { upper: threshold.upper } : {}) };
  if (value === null) return { rag: def.absentIsGreen ? 'GREEN' : null, resolved };
  if (def.direction === 'band') {
    const low = green ?? Number.NEGATIVE_INFINITY;
    const high = threshold.upper ?? Number.POSITIVE_INFINITY;
    return { rag: value >= low && value <= high ? 'GREEN' : 'AMBER', resolved };
  }
  if (def.direction === 'lower_is_better') {
    if (green !== null && value <= green) return { rag: 'GREEN', resolved };
    if (amber === null || value <= amber) return { rag: 'AMBER', resolved };
    return { rag: 'RED', resolved };
  }
  if (green !== null && value >= green) return { rag: 'GREEN', resolved };
  if (amber === null || value >= amber) return { rag: 'AMBER', resolved };
  return { rag: 'RED', resolved };
}

const RANK: Record<Rag, number> = { GREEN: 0, AMBER: 1, RED: 2 };

export function worstRag(rags: ReadonlyArray<Rag | null>): Rag | null {
  let worst: Rag | null = null;
  for (const rag of rags) if (rag && (worst === null || RANK[rag] > RANK[worst])) worst = rag;
  return worst;
}

export function ragRank(rag: Rag | null): number {
  return rag === null ? -1 : RANK[rag];
}

/** Whether a move from `before` to `after` is an improvement; null for a trend metric or no move. */
export function better(def: MetricDef, before: number | null, after: number | null): boolean | null {
  if (before === null || after === null || before === after) return null;
  if (def.direction === 'lower_is_better') return after < before;
  if (def.direction === 'higher_is_better') return after > before;
  return null;
}
