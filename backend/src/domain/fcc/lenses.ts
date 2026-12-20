import { groupOfTenant } from '../../group/directory.ts';
import type { ThresholdRef } from './catalogue.ts';
import type { CompanyFacts, ProjectFacts, Src } from './facts.ts';
import { addDays, curveOf, HORIZON_WEEKS, type Movement, type ProjectMovements } from './forecast.ts';

/**
 * The eight lenses, computed project by project from the facts, plus the
 * figures that exist only for the business as a whole. Each metric comes back
 * as a `Part`: measured with its value (and, for a ratio, its numerator and
 * denominator; for a curve, its weekly nets), or NO_DATA or WITHHELD with the
 * reason. The engine rolls the parts up by the catalogue's rule.
 *
 * The formulas are the catalogue's (`catalogue.ts`); where a figure rests on a
 * judgement the record does not hold, the reason says which record is missing.
 */

export type RecordRow = {
  ref: string | null;
  projectId: string | null;
  label: string;
  amountMinor?: number;
  value?: number;
  date?: string;
  bucket?: string;
  detail?: string;
};

export type Part = {
  status: 'MEASURED' | 'NO_DATA' | 'WITHHELD';
  value: number | null;
  numerator?: number;
  denominator?: number;
  curve?: number[];
  reason?: string;
  records: string[];
  refs?: Partial<Record<ThresholdRef, number>>;
  rows?: RecordRow[];
};

export type Window = { from: string; to: string };
export type LensOptions = { scenario: 'actual' | 'forecast'; window: Window };

export function measured(value: number | null, records: string[], extra: Partial<Part> = {}): Part {
  return { status: 'MEASURED', value, records, ...extra };
}

export function missing(status: 'NO_DATA' | 'WITHHELD', reason: string): Part {
  return { status, value: null, reason, records: [] };
}

function failed(src: Src<unknown>): Part {
  return src.ok ? missing('NO_DATA', 'Not recorded.') : missing(src.status, src.reason);
}

function ratio(numerator: number, denominator: number, records: string[], factor: number, reasonIfEmpty: string, extra: Partial<Part> = {}): Part {
  if (denominator === 0) return { ...missing('NO_DATA', reasonIfEmpty), numerator, denominator };
  return measured((numerator / denominator) * factor, records, { numerator, denominator, ...extra });
}

const daysBetween = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000);

/** The forecast value a margin is measured against: the reported forecast, else the contract value. */
function forecastValue(pf: ProjectFacts): Src<number> {
  const forecast = pf.forecast();
  if (forecast.ok && forecast.value.reported) return { ok: true, value: forecast.value.reported.finalValueMinor, records: forecast.records };
  return pf.value();
}

/** The forecast final cost: the cost-to-complete where a forecast is recorded, else the reported forecast's cost. */
function forecastCost(pf: ProjectFacts): Src<number> {
  const ctc = pf.ctc();
  if (!ctc.ok) return ctc;
  if (ctc.value.forecast) return { ok: true, value: ctc.value.totals.finalCostMinor, records: ctc.records };
  const forecast = pf.forecast();
  if (forecast.ok && forecast.value.reported) return { ok: true, value: forecast.value.reported.finalCostMinor, records: forecast.records };
  return { ok: false, status: 'NO_DATA', reason: 'No cost-to-complete forecast is recorded and no forecast is reported.' };
}

// --- Working capital -----------------------------------------------------------------------

/**
 * A project's peak funding and its share of the funding pool, from its
 * forecast movements. Shared by the working-capital lens and by a what-if
 * tender typed in rather than held on a project (`engine.ts`).
 */
export function peakFundingParts(projectId: string, company: CompanyFacts, forecast: ProjectMovements): Record<string, Part> {
  const out: Record<string, Part> = {};
  if (forecast.status !== 'MEASURED') {
    const part = missing(forecast.status, forecast.reason ?? 'No forecast.');
    out['wc.peak_funding_minor'] = part;
    out['wc.peak_funding_pct'] = part;
  } else {
    const curve = curveOf(forecast.movements, company.day);
    const nets = curve.weeks.map((week) => week.netMinor);
    const rows: RecordRow[] = forecast.movements
      .filter((movement) => movement.date <= addDays(company.day, HORIZON_WEEKS * 7 - 1))
      .map((movement) => ({ ref: movement.source, projectId, label: movement.label, amountMinor: movement.amountMinor, date: movement.date, bucket: movement.kind }));
    const overdueRows: RecordRow[] = forecast.overdueNotForecast.map((entry) => ({ ref: entry.source, projectId, label: entry.label, amountMinor: entry.amountMinor, date: entry.date, bucket: 'OVERDUE_NOT_FORECAST' }));
    const detail = forecast.absent.length > 0 ? `Not forecast: ${forecast.absent.join(' ')}` : undefined;
    out['wc.peak_funding_minor'] = measured(curve.peakFundingMinor, forecast.records, { curve: nets, rows: [...rows, ...overdueRows], ...(detail ? { reason: detail } : {}) });
    const capacity = company.capacity();
    if (!capacity.ok) out['wc.peak_funding_pct'] = failed(capacity);
    else if (capacity.value.status !== 'KNOWN' || capacity.value.remainingMinor === null || capacity.value.remainingMinor <= 0) {
      out['wc.peak_funding_pct'] = missing('NO_DATA', capacity.value.status !== 'KNOWN' ? `The funding capacity is unknown: ${capacity.value.unknown.map((entry) => entry.remediation).join(' ')}` : 'No funding pool is left to measure against.');
    } else {
      const remaining = capacity.value.remainingMinor;
      out['wc.peak_funding_pct'] = measured((curve.peakFundingMinor / remaining) * 100, forecast.records, { numerator: curve.peakFundingMinor, denominator: remaining, curve: nets });
    }
  }
  return out;
}

function workingCapital(pf: ProjectFacts, company: CompanyFacts, forecast: ProjectMovements): Record<string, Part> {
  const out: Record<string, Part> = peakFundingParts(pf.info.projectId, company, forecast);
  const certificates = pf.certificates();
  const payables = pf.payables();
  if (!certificates.ok) out['wc.net_working_capital_minor'] = failed(certificates);
  else if (!payables.ok && payables.status === 'WITHHELD') out['wc.net_working_capital_minor'] = failed(payables);
  else {
    const received = certificates.value.receivable.reduce((sum, certificate) => sum + certificate.paidMinor, 0);
    const paidDown = certificates.value.payable.reduce((sum, certificate) => sum + certificate.paidMinor, 0);
    const settled = payables.ok ? payables.value.reduce((sum, payable) => sum + payable.settledMinor, 0) : 0;
    const any = certificates.value.receivable.length + certificates.value.payable.length + (payables.ok ? payables.value.length : 0);
    out['wc.net_working_capital_minor'] = any === 0 ? missing('NO_DATA', 'No certificate or payable is recorded on this project.') : measured(received - paidDown - settled, [...certificates.records, ...(payables.ok ? payables.records : [])]);
  }
  return out;
}

// --- Cash collection ---------------------------------------------------------------------

function cashCollection(pf: ProjectFacts, company: CompanyFacts): Record<string, Part> {
  const out: Record<string, Part> = {};
  const day = company.day;
  const from90 = addDays(day, -90);
  const certificates = pf.certificates();
  const keys = ['cash.dso_days', 'cash.aged_61_90_minor', 'cash.aged_90_plus_minor', 'cash.applied_certified_gap_pct', 'cash.valuation_to_cash_days'];
  if (!certificates.ok) for (const key of keys) out[key] = failed(certificates);
  else if (certificates.value.receivable.length === 0) for (const key of keys) out[key] = missing('NO_DATA', 'No upstream certificate is recorded on this project.');
  else {
    const records = certificates.records;
    let open = 0;
    let certified90 = 0;
    let applied = 0;
    let gap = 0;
    let days = 0;
    let paidCount = 0;
    const aged = { '0-30': 0, '31-60': 0, '61-90': 0, '90+': 0 };
    const rows: RecordRow[] = [];
    for (const certificate of certificates.value.receivable) {
      const unpaid = Math.max(0, certificate.certifiedMinor - certificate.paidMinor);
      open += unpaid;
      if (certificate.certifiedAt >= from90) certified90 += certificate.certifiedMinor;
      applied += certificate.appliedMinor;
      gap += certificate.appliedMinor - certificate.certifiedMinor;
      if (unpaid > 0 && certificate.finalDateForPayment && certificate.finalDateForPayment < day) {
        const late = daysBetween(certificate.finalDateForPayment, day);
        const bucket = late <= 30 ? '0-30' : late <= 60 ? '31-60' : late <= 90 ? '61-90' : '90+';
        aged[bucket] += unpaid;
        rows.push({ ref: `PaymentCertificate:${certificate.id}`, projectId: pf.info.projectId, label: `Certificate ${certificate.cycleNumber}`, amountMinor: unpaid, date: certificate.finalDateForPayment, bucket, detail: `${late} days past the final date for payment` });
      }
      if (certificate.certifiedMinor > 0 && certificate.paidMinor >= certificate.certifiedMinor && certificate.periodEnd && certificate.lastPaidDate) {
        days += Math.max(0, daysBetween(certificate.periodEnd, certificate.lastPaidDate));
        paidCount += 1;
      }
    }
    out['cash.dso_days'] = ratio(open * 90, certified90, records, 1, `Nothing was certified in the last 90 days to measure against; ${open} is certified and unpaid.`);
    out['cash.aged_61_90_minor'] = measured(aged['61-90'], records, { rows: rows.filter((row) => row.bucket === '61-90') });
    out['cash.aged_90_plus_minor'] = measured(aged['90+'], records, { rows: rows.filter((row) => row.bucket === '90+') });
    out['cash.applied_certified_gap_pct'] = ratio(gap, applied, records, 100, 'Nothing has been applied for.');
    out['cash.valuation_to_cash_days'] = ratio(days, paidCount, records, 1, 'No certificate has been paid in full with a valuation date on record.');
    // The ageing ladder for the lens chart and the records drill-down.
    out['cash.ageing'] = measured(aged['0-30'] + aged['31-60'] + aged['61-90'] + aged['90+'], records, { rows });
  }
  const payables = pf.payables();
  if (!certificates.ok) out['cash.dpo_days'] = failed(certificates);
  else if (!payables.ok && payables.status === 'WITHHELD') out['cash.dpo_days'] = failed(payables);
  else {
    const list = payables.ok ? payables.value : [];
    const downOpen = certificates.value.payable.reduce((sum, certificate) => sum + Math.max(0, certificate.certifiedMinor - certificate.paidMinor), 0);
    const ap = list.reduce((sum, payable) => sum + Math.max(0, payable.openMinor), 0) + downOpen;
    const purchases = list.filter((payable) => payable.approval.at.slice(0, 10) >= from90).reduce((sum, payable) => sum + payable.approvedMinor, 0)
      + certificates.value.payable.filter((certificate) => certificate.certifiedAt >= from90).reduce((sum, certificate) => sum + certificate.certifiedMinor, 0);
    out['cash.dpo_days'] = list.length + certificates.value.payable.length === 0
      ? missing('NO_DATA', 'No supplier payable or subcontract certificate is recorded on this project.')
      : ratio(ap * 90, purchases, [...certificates.records, ...(payables.ok ? payables.records : [])], 1, `Nothing was bought in the last 90 days to measure against; ${ap} is owed.`, { refs: { supplierPaymentDays: company.settings.supplierPaymentDays } });
  }
  const retention = pf.retentionReceivable();
  if (!retention.ok) {
    out['cash.retention_receivable_minor'] = failed(retention);
    out['cash.retention_undated_count'] = failed(retention);
  } else {
    out['cash.retention_receivable_minor'] = measured(retention.value.outstandingMinor, retention.records);
    out['cash.retention_undated_count'] = measured(retention.value.undatedContracts.length, retention.records, { rows: retention.value.undatedContracts.map((contractId) => ({ ref: `Contract:${contractId}`, projectId: pf.info.projectId, label: 'Retention outstanding with no release date' })) });
  }
  return out;
}

// --- Profitability -------------------------------------------------------------------------

function profitability(pf: ProjectFacts, company: CompanyFacts, options: LensOptions): Record<string, Part> {
  const out: Record<string, Part> = {};
  const ctc = pf.ctc();
  if (!ctc.ok) {
    out['profit.forecast_final_cost_minor'] = failed(ctc);
    out['profit.ctc_stale_count'] = failed(ctc);
  } else {
    const forecast = ctc.value.forecast;
    out['profit.forecast_final_cost_minor'] = !forecast && ctc.value.totals.finalCostMinor === 0 ? missing('NO_DATA', 'No cost is posted, accrued, ordered or forecast on this project.') : measured(ctc.value.totals.finalCostMinor, ctc.records);
    if (pf.info.statusGroup !== 'live' && pf.info.statusGroup !== 'defects') out['profit.ctc_stale_count'] = missing('NO_DATA', 'Not a live project; no cost forecast is expected.');
    else {
      const age = forecast ? daysBetween(forecast.recordedAt.slice(0, 10), company.day) : null;
      const stale = age === null || age > company.settings.staleCtcDays;
      out['profit.ctc_stale_count'] = measured(stale ? 1 : 0, ctc.records, stale ? { rows: [{ ref: `CostToCompleteForecast:${pf.info.projectId}-cost-to-complete`, projectId: pf.info.projectId, label: age === null ? 'No cost-to-complete forecast recorded' : `Cost-to-complete forecast ${age} days old`, ...(forecast ? { date: forecast.recordedAt.slice(0, 10) } : {}) }] } : {});
    }
  }

  const tender = pf.tenderMarginPercent();
  const refs: Part['refs'] = tender.ok && tender.value !== null ? { tenderMarginPercent: tender.value } : {};
  const value = forecastValue(pf);
  const cost = forecastCost(pf);
  if (options.scenario === 'actual') {
    const certificates = pf.certificates();
    if (!certificates.ok) out['profit.forecast_margin_pct'] = failed(certificates);
    else if (!ctc.ok) out['profit.forecast_margin_pct'] = failed(ctc);
    else {
      const certified = certificates.value.receivable.reduce((sum, certificate) => sum + certificate.certifiedMinor, 0);
      out['profit.forecast_margin_pct'] = ratio(certified - ctc.value.totals.costToDateMinor, certified, [...certificates.records, ...ctc.records], 100, 'Nothing is certified yet, so there is no margin to date.', { refs });
    }
  } else if (!value.ok) out['profit.forecast_margin_pct'] = failed(value);
  else if (!cost.ok) out['profit.forecast_margin_pct'] = failed(cost);
  else out['profit.forecast_margin_pct'] = ratio(value.value - cost.value, value.value, [...value.records, ...cost.records], 100, 'The forecast value is nil.', { refs });

  const offer = pf.offer();
  const weightValue: Src<number> = value.ok ? value : offer.ok && offer.value.price ? { ok: true, value: offer.value.price.offered.priceMinor, records: offer.records } : value;
  if (!tender.ok) out['profit.tender_margin_pct'] = failed(tender);
  else if (tender.value === null) out['profit.tender_margin_pct'] = missing('NO_DATA', 'No approved budget carries a tender margin, and no offer is priced.');
  else if (!weightValue.ok) out['profit.tender_margin_pct'] = failed(weightValue);
  else out['profit.tender_margin_pct'] = ratio((tender.value * weightValue.value) / 100, weightValue.value, weightValue.records, 100, 'The value is nil.');

  if (!tender.ok) out['profit.margin_fade_pts'] = failed(tender);
  else if (tender.value === null) out['profit.margin_fade_pts'] = missing('NO_DATA', 'No tender margin to measure the fade from.');
  else if (!value.ok) out['profit.margin_fade_pts'] = failed(value);
  else if (!cost.ok) out['profit.margin_fade_pts'] = failed(cost);
  else out['profit.margin_fade_pts'] = ratio((tender.value * value.value) / 100 - (value.value - cost.value), value.value, [...value.records, ...cost.records], 100, 'The forecast value is nil.');

  if (!offer.ok) {
    for (const key of ['profit.prelims_build_pct', 'profit.overhead_build_pct', 'profit.profit_build_pct', 'profit.quote_coverage_pct']) out[key] = failed(offer);
  } else if (!offer.value.build || !offer.value.price) {
    for (const key of ['profit.prelims_build_pct', 'profit.overhead_build_pct', 'profit.profit_build_pct', 'profit.quote_coverage_pct']) out[key] = missing('NO_DATA', 'No price build-up is recorded on this project.');
  } else {
    const lines = offer.value.build.lines;
    const sum = (component: string) => lines.filter((line) => line.component === component).reduce((total, line) => total + line.amountMinor, 0);
    const costBase = offer.value.price.offered.costBaseMinor;
    const price = offer.value.price.offered.priceMinor;
    out['profit.prelims_build_pct'] = ratio(sum('SITE_TIME'), costBase, offer.records, 100, 'The cost base is nil.');
    out['profit.overhead_build_pct'] = ratio(sum('ALLOCATED_OVERHEAD'), costBase, offer.records, 100, 'The cost base is nil.');
    out['profit.profit_build_pct'] = ratio((offer.value.price.offered.marginPercent * price) / 100, price, offer.records, 100, 'The price is nil.', { refs: { riskProfitFloorPercent: pf.riskClass === 'HIGH' ? 8 : 5 } });
    out['profit.quote_coverage_pct'] = ratio(offer.value.coverage.coveredMinor, offer.value.coverage.materialMinor, offer.records, 100, 'No material line needs a quotation.');
  }
  const quotations = pf.quotations();
  if (!quotations.ok) out['profit.thin_quote_packages'] = failed(quotations);
  else {
    const used = quotations.value.quotations.filter((quotation) => quotation.usedInPrice);
    if (used.length === 0) out['profit.thin_quote_packages'] = missing('NO_DATA', 'No quotation the price relies on is recorded.');
    else {
      const packages = new Map<string, number>();
      for (const quotation of quotations.value.quotations) {
        const key = quotation.packageName.trim().toLowerCase();
        if (!used.some((entry) => entry.packageName.trim().toLowerCase() === key)) continue;
        packages.set(key, (packages.get(key) ?? 0) + (quotation.issues.length === 0 ? 1 : 0));
      }
      const thin = [...packages.entries()].filter(([, valid]) => valid < 3);
      out['profit.thin_quote_packages'] = measured(thin.length, quotations.records, { rows: thin.map(([name, valid]) => ({ ref: null, projectId: pf.info.projectId, label: name, value: valid, detail: `${valid} valid quotation${valid === 1 ? '' : 's'}` })) });
    }
  }
  return out;
}

// --- Bonding (project share) -------------------------------------------------------------

function bonding(pf: ProjectFacts, company: CompanyFacts): Record<string, Part> {
  const bonds = company.bonds();
  if (!bonds.ok) return { 'bond.terms_no_go_count': failed(bonds), 'bond.expiring_60d_count': failed(bonds) };
  if (bonds.value.bonds.length === 0) {
    const part = missing('NO_DATA', 'No bonds or facilities recorded — add one.');
    return { 'bond.terms_no_go_count': part, 'bond.expiring_60d_count': part };
  }
  const mine = bonds.value.bonds.filter((bond) => bond.projectId === pf.info.projectId && bond.status === 'ACTIVE');
  const value = pf.value();
  const noGo = mine.filter((bond) => bond.onDemand === true || (value.ok && value.value > 0 && bond.amountMinor > value.value * 0.1));
  const expiring = mine.filter((bond) => bond.expiringSoon);
  const records = mine.map((bond) => `BondGuarantee:${bond.id}`);
  const row = (bond: (typeof mine)[number], detail: string): RecordRow => ({ ref: `BondGuarantee:${bond.id}`, projectId: pf.info.projectId, label: `${bond.kind} ${bond.reference}`, amountMinor: bond.amountMinor, ...(bond.expiresOn ? { date: bond.expiresOn } : {}), detail });
  const unvalued = !value.ok && mine.some((bond) => bond.onDemand !== true);
  return {
    'bond.terms_no_go_count': measured(noGo.length, records, { rows: noGo.map((bond) => row(bond, bond.onDemand ? 'Callable on demand' : 'Above 10% of the contract value')), ...(unvalued ? { reason: 'No contract value, so only on-demand bonds are tested; the 10% test needs an executed contract.' } : {}) }),
    'bond.expiring_60d_count': measured(expiring.length, records, { rows: expiring.map((bond) => row(bond, 'Expires within 60 days')) }),
  };
}

// --- Contractual risk ----------------------------------------------------------------------

function contractualRisk(pf: ProjectFacts, company: CompanyFacts): Record<string, Part> {
  const out: Record<string, Part> = {};
  const terms = company.terms();
  if (!terms.ok) out['risk.no_go_open_count'] = failed(terms);
  else {
    const mine = terms.value.filter((term) => term.projectId === pf.info.projectId);
    const registered = new Set(mine.filter((term) => term.clauseRef).map((term) => term.clauseRef!.toLowerCase()));
    const open = mine.filter((term) => term.status === 'OPEN' && term.noGo && (term.clauseType === 'OTHER' || company.settings.noGoClauses.includes(term.clauseType)));
    const rows: RecordRow[] = open.map((term) => ({ ref: `FccContractTerm:${term.id}`, projectId: pf.info.projectId, label: term.clauseType === 'OTHER' ? (term.otherText ?? 'Other') : term.clauseType, detail: term.valueText, bucket: 'REGISTER' }));
    const notes: string[] = [];
    const clauses = pf.clauseFindings();
    if (clauses.ok) {
      for (const finding of clauses.value) {
        if (finding.walkAway && !registered.has(finding.clauseRef.toLowerCase())) rows.push({ ref: null, projectId: pf.info.projectId, label: `${finding.clauseRef} ${finding.title}`, detail: finding.reading, bucket: 'CLAUSE_LIBRARY' });
      }
    } else if (clauses.status === 'WITHHELD') notes.push('Clause-library findings are not shown to your role; the count is from the register and the tender review.');
    if (pf.info.statusGroup === 'pipeline') {
      const review = pf.reviewSevere();
      if (review.ok) {
        for (const row of review.value) {
          const key = `review:${row.topic}`.toLowerCase();
          if (!registered.has(key) && !(row.clause && registered.has(row.clause.toLowerCase()))) rows.push({ ref: null, projectId: pf.info.projectId, label: row.title, detail: row.effect, bucket: 'TENDER_REVIEW' });
        }
      } else if (review.status === 'WITHHELD') notes.push('The tender review is not shown to your role.');
    }
    out['risk.no_go_open_count'] = measured(rows.length, mine.map((term) => `FccContractTerm:${term.id}`), { rows, ...(notes.length ? { reason: notes.join(' ') } : {}) });
  }

  const lac = company.lossCapital();
  const forecast = pf.forecast();
  let loss: Src<number> = { ok: false, status: 'NO_DATA', reason: 'No downside forecast is computable and no pipeline credible loss is recorded.' };
  if (forecast.ok && forecast.value.downside.computable) loss = { ok: true, value: Math.max(0, -forecast.value.downside.profitMinor), records: forecast.records };
  else if (pf.info.statusGroup === 'pipeline') {
    const economics = pf.economics();
    if (!economics.ok) loss = economics;
    else if (economics.value.credibleLossMinor !== null) loss = { ok: true, value: economics.value.credibleLossMinor, records: [] };
  } else if (!forecast.ok) loss = forecast;
  if (!loss.ok) {
    out['risk.single_project_loss_pct'] = failed(loss);
    out['risk.portfolio_loss_pct'] = failed(loss);
  } else if (!lac.ok) {
    out['risk.single_project_loss_pct'] = failed(lac);
    out['risk.portfolio_loss_pct'] = failed(lac);
  } else if (lac.value.valueMinor === null) {
    out['risk.single_project_loss_pct'] = missing('NO_DATA', lac.value.basis);
    out['risk.portfolio_loss_pct'] = missing('NO_DATA', lac.value.basis);
  } else {
    const part = measured((loss.value / lac.value.valueMinor) * 100, loss.records, { numerator: loss.value, denominator: lac.value.valueMinor });
    out['risk.single_project_loss_pct'] = part;
    out['risk.portfolio_loss_pct'] = part;
  }

  const contract = pf.contract();
  if (!contract.ok) out['risk.ld_cap_breach_count'] = failed(contract);
  else {
    const c = contract.value;
    const hasLds = (c.liquidatedDamagesPerDayMinor ?? 0) > 0;
    const capPercent = c.ldCapPercent ?? (c.ldCapMinor !== null && c.contractSumMinor > 0 ? (c.ldCapMinor / c.contractSumMinor) * 100 : null);
    const breach = hasLds && (capPercent === null || capPercent > 10);
    out['risk.ld_cap_breach_count'] = measured(breach ? 1 : 0, contract.records, breach ? { rows: [{ ref: `Contract:${c.contractId}`, projectId: pf.info.projectId, label: capPercent === null ? 'Liquidated damages uncapped' : `Liquidated damages capped at ${capPercent.toFixed(1)}%` }] } : {});
  }

  const changes = pf.changes();
  if (!changes.ok) {
    out['risk.notice_compliance_pct'] = failed(changes);
    out['risk.variations_at_risk_pct'] = failed(changes);
  } else {
    const now = `${company.day}T23:59:59.999Z`;
    const due = changes.value.filter((change) => change.legalDeadline && (change.legalDeadline.at <= now || change.services.length > 0));
    const inTime = due.filter((change) => change.services.some((service) => service.servedAt <= change.legalDeadline!.at));
    out['risk.notice_compliance_pct'] = ratio(inTime.length, due.length, changes.records, 100, 'No contractual notice has fallen due.', {
      rows: due.filter((change) => !inTime.includes(change)).map((change) => ({ ref: `ChangeEvent:${change.id}`, projectId: pf.info.projectId, label: change.reference, date: change.legalDeadline!.at.slice(0, 10), detail: `Notice under ${change.legalDeadline!.clause} not served by its deadline` })),
    });
    if (changes.value.some((change) => change.cash === null)) out['risk.variations_at_risk_pct'] = missing('WITHHELD', 'Withheld: your role is not shown the commercial values of changes.');
    else {
      const value = pf.value();
      const cutoff = new Date(Date.parse(`${company.day}T00:00:00Z`) - 30 * 86_400_000).toISOString();
      const old = changes.value.filter((change) => change.loggedAt < cutoff && (change.cash?.split.unresolvedMinor ?? 0) > 0);
      const unresolved = old.reduce((sum, change) => sum + (change.cash?.split.unresolvedMinor ?? 0), 0);
      out['risk.variations_at_risk_pct'] = !value.ok ? failed(value) : ratio(unresolved, value.value, [...changes.records, ...value.records], 100, 'The contract value is nil.', { rows: old.map((change) => ({ ref: `ChangeEvent:${change.id}`, projectId: pf.info.projectId, label: change.reference, amountMinor: change.cash?.split.unresolvedMinor ?? 0, date: change.loggedAt.slice(0, 10) })) });
    }
  }
  return out;
}

// --- Preliminaries -----------------------------------------------------------------------

function prelims(pf: ProjectFacts, company: CompanyFacts): Record<string, Part> {
  const keys = ['prelims.unrecovered_minor', 'prelims.unrecovered_pct', 'prelims.recovery_rate_pct', 'prelims.overrun_weeks', 'prelims.overrun_no_eot_count', 'prelims.eot_cover_pct'];
  const all = company.prelims();
  if (!all.ok) return Object.fromEntries(keys.map((key) => [key, failed(all)]));
  const lines = all.value.filter((line) => line.projectId === pf.info.projectId);
  if (lines.length === 0) return Object.fromEntries(keys.map((key) => [key, missing('NO_DATA', 'No preliminary lines are recorded on this project.')]));
  const records = lines.map((line) => `FccPrelimLine:${line.id}`);
  const row = (line: (typeof lines)[number], extra: Partial<RecordRow>): RecordRow => ({ ref: `FccPrelimLine:${line.id}`, projectId: pf.info.projectId, label: line.item, ...extra });
  const unrecovered = lines.reduce((sum, line) => sum + (line.spendToDateMinor - line.recoveredToDateMinor), 0);
  const budget = lines.reduce((sum, line) => sum + line.budgetMinor, 0);
  const recovered = lines.reduce((sum, line) => sum + line.recoveredToDateMinor, 0);
  const earned = lines.reduce((sum, line) => sum + line.budgetMinor * (line.weeksPlanned > 0 ? Math.min(1, line.weeksActual / line.weeksPlanned) : 1), 0);
  const time = lines.filter((line) => line.basis === 'TIME');
  const overrunning = time.filter((line) => line.weeksActual > line.weeksPlanned);
  const exposure = (line: (typeof lines)[number]) => (line.budgetMinor / line.weeksPlanned) * (line.weeksActual - line.weeksPlanned);
  const noEot = overrunning.filter((line) => !line.eotSubmitted);
  const lineRows = lines.map((line) => row(line, { amountMinor: line.spendToDateMinor - line.recoveredToDateMinor, bucket: line.basis, detail: `Budget ${line.budgetMinor}, recovered ${line.recoveredToDateMinor}, spent ${line.spendToDateMinor}` }));
  return {
    'prelims.unrecovered_minor': measured(unrecovered, records, { rows: lineRows }),
    'prelims.unrecovered_pct': ratio(unrecovered, budget, records, 100, 'The preliminaries budget is nil.'),
    'prelims.recovery_rate_pct': ratio(recovered, earned, records, 100, 'No preliminaries are earned yet on the recorded weeks.'),
    'prelims.overrun_weeks': measured(overrunning.reduce((sum, line) => sum + (line.weeksActual - line.weeksPlanned), 0), records, { rows: overrunning.map((line) => row(line, { value: line.weeksActual - line.weeksPlanned, detail: line.eotSubmitted ? `Extension submitted: ${line.eotReference}` : 'No extension submitted' })) }),
    'prelims.overrun_no_eot_count': measured(noEot.length, records, { rows: noEot.map((line) => row(line, { value: line.weeksActual - line.weeksPlanned })) }),
    'prelims.eot_cover_pct': ratio(Math.round(overrunning.filter((line) => line.eotSubmitted).reduce((sum, line) => sum + exposure(line), 0)), Math.round(overrunning.reduce((sum, line) => sum + exposure(line), 0)), records, 100, 'No time-based line is overrunning.'),
  };
}

// --- Unbillable time ---------------------------------------------------------------------

function monthBounds(day: string, back: number): Window {
  const date = new Date(`${day}T00:00:00Z`);
  const start = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - back, 1));
  const end = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - back + 1, 0));
  return { from: start.toISOString().slice(0, 10), to: end.toISOString().slice(0, 10) };
}

type TimeEntryLite = { id: string; projectId: string | null; role: string; date: string; hours: number; billable: boolean; recoveryRoute: string; costMinor: number };

/** The time figures over a set of entries; shared by a project and by the business's own (no-project) time. */
export function timeParts(entries: TimeEntryLite[], projectId: string | null, day: string, window: Window): Record<string, Part> {
  if (entries.length === 0) {
    const part = missing('NO_DATA', projectId ? 'No time is recorded on this project.' : 'No time is recorded against the business.');
    return { 'time.unbillable_minor': part, 'time.unbillable_growth_pct': part, 'time.billable_ratio_pct': part };
  }
  const records = entries.map((entry) => `FccTimeEntry:${entry.id}`);
  const inWindow = entries.filter((entry) => entry.date >= window.from && entry.date <= window.to);
  const unbillable = (list: TimeEntryLite[]) => list.filter((entry) => entry.recoveryRoute === 'NONE').reduce((sum, entry) => sum + entry.costMinor, 0);
  const thisMonth = monthBounds(day, 0);
  const lastMonth = monthBounds(day, 1);
  const within = (bounds: Window) => entries.filter((entry) => entry.date >= bounds.from && entry.date <= bounds.to);
  const hours = inWindow.reduce((sum, entry) => sum + entry.hours, 0);
  return {
    'time.unbillable_minor': measured(unbillable(inWindow), records, { rows: inWindow.filter((entry) => entry.recoveryRoute === 'NONE').map((entry) => ({ ref: `FccTimeEntry:${entry.id}`, projectId: entry.projectId, label: entry.role, amountMinor: entry.costMinor, value: entry.hours, date: entry.date, bucket: entry.recoveryRoute })) }),
    'time.unbillable_growth_pct': ratio(unbillable(within(thisMonth)), unbillable(within(lastMonth)), records, 100, 'Nothing unbillable was recorded last month to compare with.'),
    'time.billable_ratio_pct': ratio(inWindow.filter((entry) => entry.billable).reduce((sum, entry) => sum + entry.hours, 0), hours, records, 100, 'No time is recorded in the period.'),
  };
}

function unbillableTime(pf: ProjectFacts, company: CompanyFacts, options: LensOptions): Record<string, Part> {
  const all = company.time();
  const keys = ['time.unbillable_minor', 'time.unbillable_growth_pct', 'time.billable_ratio_pct', 'time.over_allowance_hours', 'time.bid_time_vs_cap_pct'];
  if (!all.ok) return Object.fromEntries(keys.map((key) => [key, failed(all)]));
  const entries = all.value.filter((entry) => entry.projectId === pf.info.projectId);
  const out = timeParts(entries, pf.info.projectId, company.day, options.window);
  const lines = company.prelims();
  if (!lines.ok) out['time.over_allowance_hours'] = failed(lines);
  else {
    const allowances = lines.value.filter((line) => line.projectId === pf.info.projectId && line.namedRoleAllowance);
    if (allowances.length === 0) out['time.over_allowance_hours'] = missing('NO_DATA', 'No preliminary line names a role allowance on this project.');
    else {
      const key = (role: string) => role.trim().toLowerCase().replace(/\s+/g, ' ');
      const byRole = new Map<string, number>();
      for (const line of allowances) byRole.set(key(line.namedRoleAllowance!.role), (byRole.get(key(line.namedRoleAllowance!.role)) ?? 0) + line.namedRoleAllowance!.hours);
      const rows: RecordRow[] = [];
      let over = 0;
      for (const [role, allowance] of byRole) {
        const used = entries.filter((entry) => key(entry.role) === role).reduce((sum, entry) => sum + entry.hours, 0);
        if (used > allowance) {
          over += used - allowance;
          rows.push({ ref: null, projectId: pf.info.projectId, label: role, value: used - allowance, detail: `${used} hours recorded against an allowance of ${allowance}` });
        }
      }
      out['time.over_allowance_hours'] = measured(over, allowances.map((line) => `FccPrelimLine:${line.id}`), { rows });
    }
  }
  if (pf.info.statusGroup !== 'pipeline') out['time.bid_time_vs_cap_pct'] = missing('NO_DATA', 'Not a pipeline project; the pursuit cap applies to bids.');
  else if (company.settings.targetMarginPercent === null) out['time.bid_time_vs_cap_pct'] = missing('NO_DATA', 'Set a target margin in the Financial Control Centre settings to size the pursuit cap.');
  else {
    const economics = pf.economics();
    if (!economics.ok) out['time.bid_time_vs_cap_pct'] = failed(economics);
    else if (economics.value.offeredPriceMinor === null || economics.value.winProbabilityPercent === null) out['time.bid_time_vs_cap_pct'] = missing('NO_DATA', economics.value.missing.join(' ') || 'No offered price or win probability.');
    else {
      const cap = (economics.value.offeredPriceMinor * company.settings.targetMarginPercent * economics.value.winProbabilityPercent) / 100 / 100 / company.settings.pursuitDivisor;
      const spent = entries.reduce((sum, entry) => sum + entry.costMinor, 0);
      out['time.bid_time_vs_cap_pct'] = ratio(spent, Math.round(cap), entries.map((entry) => `FccTimeEntry:${entry.id}`), 100, 'The pursuit cap is nil.');
    }
  }
  return out;
}

// --- Future liabilities ------------------------------------------------------------------

export const LIABILITY_BUCKETS = ['0-4w', '5-13w', '14-52w', '52w+', 'undated'] as const;

function bucketOf(day: string, due: string | undefined): (typeof LIABILITY_BUCKETS)[number] {
  if (!due) return 'undated';
  const weeks = Math.floor(Math.max(0, daysBetween(day, due)) / 7);
  return weeks <= 4 ? '0-4w' : weeks <= 13 ? '5-13w' : weeks <= 52 ? '14-52w' : '52w+';
}

type Liability = { ref: string | null; projectId: string | null; label: string; amountMinor: number; probabilityPercent: number; dueDate?: string; claim: boolean };

/** The liability figures over a set of liabilities; shared by a project and the business's own commitments. */
export function liabilityParts(items: Liability[], day: string, lac: Src<{ valueMinor: number | null; basis: string }>, records: string[]): Record<string, Part> {
  const horizon13 = addDays(day, 13 * 7 - 1);
  const horizon52 = addDays(day, 52 * 7 - 1);
  const weighted = (item: Liability) => Math.round((item.amountMinor * item.probabilityPercent) / 100);
  const rows: RecordRow[] = items.map((item) => ({ ref: item.ref, projectId: item.projectId, label: item.label, amountMinor: item.amountMinor, value: weighted(item), ...(item.dueDate ? { date: item.dueDate } : {}), bucket: bucketOf(day, item.dueDate), detail: `${item.probabilityPercent}% likely` }));
  const out: Record<string, Part> = {
    'liab.weighted_13w_minor': measured(items.filter((item) => item.dueDate && item.dueDate <= horizon13).reduce((sum, item) => sum + weighted(item), 0), records, { rows: rows.filter((row) => row.date && row.date <= horizon13) }),
    'liab.weighted_12m_minor': measured(items.filter((item) => item.dueDate && item.dueDate <= horizon52).reduce((sum, item) => sum + weighted(item), 0), records),
    'liab.gross_minor': measured(items.reduce((sum, item) => sum + item.amountMinor, 0), records, { rows }),
  };
  const claims = items.filter((item) => item.claim).reduce((sum, item) => sum + weighted(item), 0);
  if (!lac.ok) out['liab.claims_pct_lac'] = failed(lac);
  else if (lac.value.valueMinor === null) out['liab.claims_pct_lac'] = missing('NO_DATA', lac.value.basis);
  else out['liab.claims_pct_lac'] = measured((claims / lac.value.valueMinor) * 100, records, { numerator: claims, denominator: lac.value.valueMinor, rows: rows.filter((_, index) => items[index]!.claim) });
  return out;
}

function futureLiabilities(pf: ProjectFacts, company: CompanyFacts): Record<string, Part> {
  const keys = ['liab.weighted_13w_minor', 'liab.weighted_12m_minor', 'liab.gross_minor', 'liab.claims_pct_lac'];
  const projectId = pf.info.projectId;
  const budget = pf.budget();
  const retention = pf.retentionPayable();
  const provisions = company.liabilities();
  const commitments = company.commitments();
  const refused = [provisions, commitments, budget, retention].find((src) => !src.ok && src.status === 'WITHHELD');
  if (refused) return Object.fromEntries(keys.map((key) => [key, failed(refused)]));
  const items: Liability[] = [];
  const records: string[] = [];
  if (budget.ok) {
    for (const subcontract of budget.value.subcontracts) {
      // Already net of what is certified or received (`budgetPosition`): the buckets are disjoint.
      const open = subcontract.committedMinor;
      if (open > 0) items.push({ ref: `Subcontract:${subcontract.subcontractId}`, projectId, label: `Subcontract ${subcontract.reference}, committed and not paid`, amountMinor: open, probabilityPercent: 100, claim: false });
    }
    for (const order of budget.value.orders) {
      const open = order.committedMinor;
      if (open > 0) items.push({ ref: `PurchaseOrder:${order.orderId}`, projectId, label: `Order ${order.number}, committed and not paid`, amountMinor: open, probabilityPercent: 100, claim: false });
    }
    records.push(...budget.records);
  }
  if (retention.ok) {
    for (const contract of retention.value.contracts) items.push({ ref: `ContractPaymentProfile:${contract.contractId}`, projectId, label: `Retention payable, ${contract.reference}`, amountMinor: contract.liabilityMinor, probabilityPercent: 100, claim: false });
    records.push(...retention.records);
  }
  if (provisions.ok) {
    for (const provision of provisions.value.provisions.filter((entry) => entry.projectId === projectId && entry.status === 'OPEN')) {
      items.push({ ref: `LiabilityProvision:${provision.id}`, projectId, label: `${provision.source} provision: ${provision.description}`, amountMinor: provision.estimatedCostMinor, probabilityPercent: 100, claim: provision.source === 'CLAIM' || provision.source === 'ADJUDICATION' });
      records.push(`LiabilityProvision:${provision.id}`);
    }
  }
  if (commitments.ok) {
    for (const commitment of commitments.value.filter((entry) => entry.projectId === projectId)) {
      items.push({ ref: `FccCommitment:${commitment.id}`, projectId, label: `${commitment.kind}: ${commitment.note}`, amountMinor: commitment.amountMinor, probabilityPercent: commitment.probabilityPercent, ...(commitment.dueDate ? { dueDate: commitment.dueDate } : {}), claim: commitment.kind === 'CLAIM' });
      records.push(`FccCommitment:${commitment.id}`);
    }
  }
  if (!budget.ok && !retention.ok && items.length === 0) return Object.fromEntries(keys.map((key) => [key, missing('NO_DATA', 'No commitment, retention, provision or claim is recorded on this project.')]));
  return liabilityParts(items, company.day, company.lossCapital(), records);
}

/** Every metric for one project. */
export function projectParts(pf: ProjectFacts, company: CompanyFacts, forecast: ProjectMovements, options: LensOptions): Record<string, Part> {
  return {
    ...workingCapital(pf, company, forecast),
    ...cashCollection(pf, company),
    ...profitability(pf, company, options),
    ...bonding(pf, company),
    ...contractualRisk(pf, company),
    ...prelims(pf, company),
    ...unbillableTime(pf, company, options),
    ...futureLiabilities(pf, company),
  };
}

// --- The business's own figures -----------------------------------------------------------

export type PipelineBond = { projectId: string; name: string; bondMinor: number; winProbabilityPercent: number; weightedMinor: number };

/** Figures that exist only for the business: cash floor, cover, funding gap, bonding headroom, intercompany, and its own time and commitments. */
export function businessParts(
  company: CompanyFacts,
  combined: { movements: Movement[]; withheld: number; measured: number },
  business: { status: 'MEASURED' | 'NO_DATA' | 'WITHHELD'; reason?: string; movements: Movement[]; weeklyOverheadMinor: number; openingCashMinor: number | null; records: string[] },
  pipelineBonds: PipelineBond[],
  scopeProjects: ProjectFacts[],
  options: LensOptions,
): Record<string, Part> {
  const out: Record<string, Part> = {};
  const day = company.day;
  const position = company.position();
  const bonds = company.bonds();

  // Cash floor, cover and the funding gap.
  if (business.status !== 'MEASURED' || business.openingCashMinor === null) {
    const part = missing(business.status === 'MEASURED' ? 'NO_DATA' : business.status, business.reason ?? "The company's cash has not been recorded.");
    out['wc.cash_floor_minor'] = part;
    out['wc.weeks_of_cover'] = part;
    out['wc.funding_gap_week'] = part;
  } else {
    const curve = curveOf([...combined.movements, ...business.movements], day, business.openingCashMinor, business.weeklyOverheadMinor);
    const weeklyFixed = position.ok && position.value ? Math.round((position.value.fixedOverheadMonthlyMinor * 12) / 52) : 0;
    const floor = Math.round(company.settings.cashFloorWeeks * weeklyFixed);
    const partial = combined.withheld > 0 ? { reason: `${combined.withheld} project${combined.withheld === 1 ? ' is' : 's are'} withheld or not forecast and left out of the curve.` } : {};
    const rows: RecordRow[] = curve.weeks.map((week) => ({ ref: null, projectId: null, label: `Week ${week.week}`, amountMinor: week.closingMinor ?? 0, date: week.from, bucket: `W${week.week}`, detail: `In ${week.inMinor}, out ${week.outMinor}` }));
    out['wc.cash_floor_minor'] = measured(curve.lowestClosingMinor, business.records, { refs: { cashFloorMinor: floor }, rows, ...partial });
    const restricted = bonds.ok ? bonds.value.restrictedCashMinor : 0;
    out['wc.weeks_of_cover'] = weeklyFixed === 0 ? missing('NO_DATA', 'No fixed overhead is recorded to measure cover against.') : measured((business.openingCashMinor - restricted) / weeklyFixed, business.records, { numerator: business.openingCashMinor - restricted, denominator: weeklyFixed });
    const breach = curve.weeks.find((week) => week.closingMinor !== null && week.closingMinor < floor);
    out['wc.funding_gap_week'] = measured(breach ? breach.week : null, business.records, { refs: { cashFloorMinor: floor }, ...(breach ? {} : { reason: 'No week in the 13-week horizon closes below the cash floor.' }), ...partial });
  }

  // Bonding headroom, utilisation and collateral.
  if (!bonds.ok) {
    for (const key of ['bond.headroom_minor', 'bond.utilisation_pct', 'bond.collateral_minor']) out[key] = failed(bonds);
  } else if (!position.ok) {
    for (const key of ['bond.headroom_minor', 'bond.utilisation_pct']) out[key] = failed(position);
    out['bond.collateral_minor'] = measured(bonds.value.restrictedCashMinor, bonds.records);
  } else {
    const facility = position.value?.bondingFacilityMinor ?? 0;
    if (facility === 0 && bonds.value.bonds.length === 0) {
      for (const key of ['bond.headroom_minor', 'bond.utilisation_pct', 'bond.collateral_minor']) out[key] = missing('NO_DATA', 'No bonds or facilities recorded — add one.');
    } else {
      const pipeline = pipelineBonds.reduce((sum, entry) => sum + entry.weightedMinor, 0);
      const rows: RecordRow[] = pipelineBonds.map((entry) => ({ ref: null, projectId: entry.projectId, label: `${entry.name}: pipeline bond`, amountMinor: entry.bondMinor, value: entry.weightedMinor, detail: `${entry.winProbabilityPercent}% win probability` }));
      out['bond.headroom_minor'] = facility === 0 ? missing('NO_DATA', `Bonds of ${bonds.value.facilityUsedMinor} are out and no bonding facility is recorded.`) : measured(facility - bonds.value.facilityUsedMinor - pipeline, [...bonds.records, ...position.records], { rows });
      out['bond.utilisation_pct'] = facility === 0 ? missing('NO_DATA', 'No bonding facility is recorded.') : measured((bonds.value.facilityUsedMinor / facility) * 100, [...bonds.records, ...position.records], { numerator: bonds.value.facilityUsedMinor, denominator: facility });
      out['bond.collateral_minor'] = measured(bonds.value.restrictedCashMinor, bonds.records);
    }
  }

  // Intercompany: shown only in a group, with a recharge rate set.
  const group = groupOfTenant(company.platform, company.ctx.tenantId);
  if (group && company.settings.rechargeRatePercent !== null) {
    const sisters = new Set(
      group.costCentres
        .filter((centre) => centre.tenantId !== company.ctx.tenantId)
        .map((centre) => company.platform.tenant(centre.tenantId).legalName.trim().toLowerCase()),
    );
    let recharged = 0;
    const rows: RecordRow[] = [];
    let refused: Part | null = null;
    for (const pf of scopeProjects) {
      const payables = pf.payables();
      if (!payables.ok) {
        if (payables.status === 'WITHHELD') refused = failed(payables);
        continue;
      }
      for (const payable of payables.value) {
        if (!sisters.has(payable.supplierName.trim().toLowerCase())) continue;
        recharged += payable.approvedMinor;
        rows.push({ ref: `PaymentRequest:${payable.requestId}`, projectId: pf.info.projectId, label: payable.supplierName, amountMinor: payable.approvedMinor, date: payable.approval.at.slice(0, 10) });
      }
    }
    out['profit.intercompany_recharge_minor'] = refused ?? measured(recharged, rows.map((row) => row.ref!).filter(Boolean), { rows });
    out['profit.intercompany_rate_check'] = missing('NO_DATA', "The recharge's cost basis sits in the sister company's books, which this company cannot read, so the rate cannot be checked here.");
  }

  // The business's own time (no project) and commitments (no project).
  const time = company.time();
  if (time.ok) {
    const own = time.value.filter((entry) => entry.projectId === null);
    if (own.length > 0) Object.assign(out, timeParts(own, null, day, options.window));
  }
  const commitments = company.commitments();
  if (commitments.ok) {
    const own = commitments.value.filter((entry) => entry.projectId === null);
    if (own.length > 0) {
      const items: Liability[] = own.map((commitment) => ({ ref: `FccCommitment:${commitment.id}`, projectId: null, label: `${commitment.kind}: ${commitment.note}`, amountMinor: commitment.amountMinor, probabilityPercent: commitment.probabilityPercent, ...(commitment.dueDate ? { dueDate: commitment.dueDate } : {}), claim: commitment.kind === 'CLAIM' }));
      Object.assign(out, liabilityParts(items, day, company.lossCapital(), own.map((commitment) => `FccCommitment:${commitment.id}`)));
    }
  }
  return out;
}

/** A pipeline project's bond: the ITT performance bond % × the offered price, weighted by win probability. */
export function pipelineBondOf(pf: ProjectFacts): PipelineBond | null {
  if (pf.info.statusGroup !== 'pipeline') return null;
  const percent = pf.ittBondPercent();
  const economics = pf.economics();
  if (!percent.ok || percent.value === null || !economics.ok || economics.value.offeredPriceMinor === null || economics.value.winProbabilityPercent === null) return null;
  const bondMinor = Math.round((economics.value.offeredPriceMinor * percent.value) / 100);
  return { projectId: pf.info.projectId, name: pf.info.name, bondMinor, winProbabilityPercent: economics.value.winProbabilityPercent, weightedMinor: Math.round((bondMinor * economics.value.winProbabilityPercent) / 100) };
}

