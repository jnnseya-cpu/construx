import { createHash } from 'node:crypto';
import { DomainError } from '../../core/errors.ts';
import { ulid } from '../../core/ids.ts';
import { authorise, authoriseAny, write, type EngineContext } from '../../engines/context.ts';
import { isoDate, minor, oneOf, optionalText, personOnly, text, today } from './common.ts';
import type { TenderQuotation } from './registers.ts';

/**
 * The offer: what the price is built from, what it is, and whether the supplier
 * prices behind it can bear it (the uploaded specification's C02 and its
 * QUOTE_INVALID and PRICE_INCOMPLETE rules).
 *
 * **The price.** Fully loaded: cost ÷ (1 − margin). Contribution: the same, with
 * central overhead taken out of the cost base — labelled as such, because it is
 * a different number answering a different question. A target margin of 100%
 * or more, or below zero, is refused under the standard policy. Every amount is
 * in minor units and the offer is rounded once, at the end, half away from zero.
 *
 * **Markup is not margin.** A 20% supplier markup on £43,000 is £51,600; a 20%
 * margin on £47,500 of cost is £59,375. The markup price earns 7.95% once the
 * cost it does not mark up is paid. Both are shown, side by side, so nobody
 * prices one believing it is the other.
 *
 * **Complete.** Direct costs, site time, temporary works, design, quality,
 * testing, insurance, bonds, finance, quantified risk and allocated overhead each
 * carry a cost or a reason it is nil. A component with neither is
 * PRICE_INCOMPLETE.
 *
 * **Supported.** Each material line is matched to a supplier quotation on item,
 * quantity, currency, delivery, exclusions and validity through the date it has
 * to be ordered. A critical item must be covered outright; covered material
 * value must be at least 90% of all material value; an alternative quotation
 * never counts the same line twice. A failure is QUOTE_INVALID, and coverage
 * above 90% does not excuse an uncovered critical item.
 *
 * The evaluation is re-run by the award gate (`contractacceptance`) whenever a
 * build-up exists, and a changed build-up or quotation leaves the commercial
 * approval stale.
 */

export const PRICE_COMPONENTS = [
  'DIRECT_COST',
  'SITE_TIME',
  'TEMPORARY_WORKS',
  'DESIGN',
  'QUALITY',
  'TESTING',
  'INSURANCE',
  'BONDS',
  'FINANCE',
  'QUANTIFIED_RISK',
  'ALLOCATED_OVERHEAD',
] as const;
export type PriceComponent = (typeof PRICE_COMPONENTS)[number];

export const PRICING_BASES = ['FULLY_LOADED', 'CONTRIBUTION'] as const;
export type PricingBasis = (typeof PRICING_BASES)[number];

export type CostLine = {
  id: string;
  component: PriceComponent;
  description: string;
  amountMinor: number;
  /** Set where the line is a nil entry: why it is nil. */
  zeroReason?: string;
  /** A material line is supported by a supplier quotation. */
  material?: { item: string; quantity: number; critical: boolean; requiredOrderDate: string; deliveryRequired: boolean };
};

export type OfferBuild = {
  version: number;
  currency: string;
  basis: PricingBasis;
  targetMarginPercent: number;
  lines: CostLine[];
  builtBy: string;
  builtAt: string;
};

type OfferState = { id: string; projectId: string; builds: OfferBuild[] };

const L3 = { dataSensitivity: 'COMMERCIAL_L3' as const };
const offerRef = (projectId: string) => ({ refType: 'OfferBuild', refId: `${projectId}-offer` });

/** Round half away from zero, once. */
function roundOnce(value: number): number {
  return Math.sign(value) * Math.round(Math.abs(value));
}

export type PriceResult = { basis: PricingBasis; costBaseMinor: number; priceMinor: number; marginPercent: number };

/** Price = cost ÷ (1 − margin), rounded once. Contribution excludes allocated overhead from the cost base. */
export function priceOf(lines: ReadonlyArray<Pick<CostLine, 'component' | 'amountMinor'>>, basis: PricingBasis, targetMarginPercent: number): PriceResult {
  if (!Number.isFinite(targetMarginPercent) || targetMarginPercent < 0 || targetMarginPercent >= 100) {
    throw new DomainError('MARGIN_POLICY', 'Under the standard policy a target margin is at least 0% and below 100%.', 422, [{ field: 'targetMarginPercent', message: '0 to under 100' }]);
  }
  const costBaseMinor = lines.filter((line) => basis === 'FULLY_LOADED' || line.component !== 'ALLOCATED_OVERHEAD').reduce((sum, line) => sum + line.amountMinor, 0);
  const priceMinor = roundOnce(costBaseMinor / (1 - targetMarginPercent / 100));
  return { basis, costBaseMinor, priceMinor, marginPercent: targetMarginPercent };
}

export type MarkupComparison = {
  markup: { priceMinor: number; percent: number; effectiveMarginPercent: number };
  margin: { priceMinor: number; percent: number };
  explanation: string;
};

/**
 * A supplier markup against a margin, on the same costs. The markup is applied
 * to the supplier lines only — which is how a markup is quoted — and the
 * effective margin is what it earns once every cost is paid.
 */
export function compareMarkupAndMargin(input: { supplierCostMinor: number; otherCostMinor: number; percent: number }): MarkupComparison {
  const supplier = minor(input.supplierCostMinor, 'supplierCostMinor');
  const other = minor(input.otherCostMinor, 'otherCostMinor');
  if (!Number.isFinite(input.percent) || input.percent < 0 || input.percent >= 100) {
    throw new DomainError('FIELD_INVALID', 'percent: 0 to under 100', 422, [{ field: 'percent', message: '0 to under 100' }]);
  }
  const markupPrice = roundOnce(supplier * (1 + input.percent / 100));
  const total = supplier + other;
  const effective = markupPrice === 0 ? 0 : ((markupPrice - total) / markupPrice) * 100;
  const marginPrice = roundOnce(total / (1 - input.percent / 100));
  return {
    markup: { priceMinor: markupPrice, percent: input.percent, effectiveMarginPercent: Number(effective.toFixed(2)) },
    margin: { priceMinor: marginPrice, percent: input.percent },
    explanation: `A ${input.percent}% markup on the supplier cost prices at ${markupPrice} and earns ${effective.toFixed(2)}% once the other cost of ${other} is paid; a ${input.percent}% margin on all ${total} of cost prices at ${marginPrice}.`,
  };
}

function loadOffer(ctx: EngineContext): OfferState {
  const record = ctx.ledger.get(offerRef(ctx.projectId));
  if (record && record.tenantId === ctx.tenantId) return record.state as unknown as OfferState;
  return { id: offerRef(ctx.projectId).refId, projectId: ctx.projectId, builds: [] };
}

/** Record the cost build-up and the basis the offer is priced on. Each version is kept. */
export function buildOffer(
  ctx: EngineContext,
  input: { currency?: string; basis: PricingBasis; targetMarginPercent: number; lines: Array<Omit<CostLine, 'id'>> },
): OfferEvaluation {
  authoriseAny(ctx, [['ESTIMATE_TENDER', 'C'], ['ESTIMATE_TENDER', 'U']], L3);
  personOnly(ctx, 'A price build-up');
  const basis = oneOf(input.basis, 'basis', PRICING_BASES);
  priceOf([], basis, input.targetMarginPercent);
  if (!Array.isArray(input.lines) || input.lines.length === 0) throw new DomainError('FIELD_INVALID', 'lines: at least one cost line', 422, [{ field: 'lines', message: 'At least one' }]);
  const currency = (input.currency ?? 'GBP').toUpperCase();
  if (!/^[A-Z]{3}$/.test(currency)) throw new DomainError('FIELD_INVALID', 'currency: a three-letter code', 422, [{ field: 'currency', message: 'ISO 4217' }]);
  const lines: CostLine[] = input.lines.map((line, index) => {
    const field = `lines[${index}]`;
    const amountMinor = minor(line.amountMinor, `${field}.amountMinor`);
    const zeroReason = optionalText(line.zeroReason, `${field}.zeroReason`, 500);
    let material: CostLine['material'];
    if (line.material) {
      const quantity = Number(line.material.quantity);
      if (!Number.isFinite(quantity) || quantity <= 0) throw new DomainError('FIELD_INVALID', `${field}.material.quantity: more than zero`, 422, [{ field: `${field}.material.quantity`, message: 'More than zero' }]);
      material = {
        item: text(line.material.item, `${field}.material.item`, 2, 200),
        quantity,
        critical: Boolean(line.material.critical),
        requiredOrderDate: isoDate(line.material.requiredOrderDate, `${field}.material.requiredOrderDate`),
        deliveryRequired: line.material.deliveryRequired !== false,
      };
    }
    return {
      id: ulid(),
      component: oneOf(line.component, `${field}.component`, PRICE_COMPONENTS),
      description: text(line.description, `${field}.description`, 2, 500),
      amountMinor,
      ...(zeroReason ? { zeroReason } : {}),
      ...(material ? { material } : {}),
    };
  });
  const state = loadOffer(ctx);
  const build: OfferBuild = { version: state.builds.length + 1, currency, basis, targetMarginPercent: input.targetMarginPercent, lines, builtBy: ctx.auth.actorId, builtAt: new Date().toISOString() };
  write(ctx, { eventType: 'OFFER_BUILT', entity: offerRef(ctx.projectId), nextState: { ...state, builds: [...state.builds, build] } as unknown as Record<string, unknown>, reason: `Version ${build.version}, ${basis.toLowerCase().replace('_', ' ')} at ${input.targetMarginPercent}%` });
  return offerEvaluationOf(ctx);
}

const normalise = (value: string) => value.trim().toLowerCase().replace(/\s+/g, ' ');

export type RuleFailure = { rule: 'PRICE_INCOMPLETE' | 'QUOTE_INVALID'; detail: string; remediation: string };

export type LineCoverage = { lineId: string; item: string; critical: boolean; valueMinor: number; coveredBy: string | null; reasons: string[] };

export type OfferEvaluation = {
  projectId: string;
  build: OfferBuild | null;
  price: { fullyLoaded: PriceResult; contribution: PriceResult; offered: PriceResult } | null;
  coverage: { lines: LineCoverage[]; materialMinor: number; coveredMinor: number; percent: number | null; limitPercent: number };
  status: 'NOT_BUILT' | 'PASS' | 'HOLD';
  failures: RuleFailure[];
  /** A digest of the build-up and the quotations behind it: what the commercial approval is bound to. */
  digest: string | null;
};

export const COVERAGE_LIMIT_PERCENT = 90;

/** Which quotation, if any, covers a material line — and every reason each candidate does not. */
function cover(line: CostLine, currency: string, quotations: TenderQuotation[]): { coveredBy: string | null; reasons: string[] } {
  const material = line.material!;
  const reasons: string[] = [];
  const candidates = quotations.filter((quotation) => quotation.item !== undefined && normalise(quotation.item) === normalise(material.item));
  if (candidates.length === 0) return { coveredBy: null, reasons: [`No quotation for ${material.item}.`] };
  for (const quotation of candidates) {
    const why: string[] = [];
    if ((quotation.currency ?? 'GBP') !== currency) why.push(`in ${quotation.currency}, not ${currency}`);
    if ((quotation.quantity ?? 0) < material.quantity) why.push(`for ${quotation.quantity ?? 0}, not the ${material.quantity} needed`);
    if (quotation.validUntil < material.requiredOrderDate) why.push(`valid until ${quotation.validUntil}, before the order date ${material.requiredOrderDate}`);
    if (quotation.validUntil < today()) why.push(`expired on ${quotation.validUntil}`);
    if (material.deliveryRequired && quotation.deliveryIncluded === false) why.push('excludes delivery');
    if ((quotation.exclusions ?? []).length > 0 && !quotation.exclusionsPricedElsewhere) why.push(`carries exclusions not priced elsewhere: ${quotation.exclusions!.join('; ')}`);
    if (!quotation.documentRef) why.push('has no quotation document');
    // The first valid quotation covers the line; an alternative for the same
    // line is not counted again, because coverage is measured per line.
    if (why.length === 0) return { coveredBy: quotation.id, reasons: [] };
    reasons.push(`${quotation.supplierName}'s quotation is ${why.join(', ')}.`);
  }
  return { coveredBy: null, reasons };
}

export function offerEvaluationOf(ctx: EngineContext): OfferEvaluation {
  const build = loadOffer(ctx).builds.at(-1) ?? null;
  const empty = { lines: [], materialMinor: 0, coveredMinor: 0, percent: null, limitPercent: COVERAGE_LIMIT_PERCENT };
  if (!build) return { projectId: ctx.projectId, build: null, price: null, coverage: empty, status: 'NOT_BUILT', failures: [], digest: null };
  const quotations = ctx.ledger.list(ctx.projectId, 'TenderQuotation').map((record) => record.state as unknown as TenderQuotation);
  const failures: RuleFailure[] = [];

  for (const component of PRICE_COMPONENTS) {
    const lines = build.lines.filter((line) => line.component === component);
    if (lines.length === 0) {
      failures.push({ rule: 'PRICE_INCOMPLETE', detail: `${component.toLowerCase().replaceAll('_', ' ')} has no entry.`, remediation: 'Price it, or enter it at nil with the reason it is nil.' });
    }
    for (const line of lines.filter((entry) => entry.amountMinor === 0 && !entry.zeroReason)) {
      failures.push({ rule: 'PRICE_INCOMPLETE', detail: `${line.description} is nil with no reason.`, remediation: 'State why it is nil, or price it.' });
    }
  }

  const coverageLines: LineCoverage[] = build.lines
    .filter((line) => line.material)
    .map((line) => ({ lineId: line.id, item: line.material!.item, critical: line.material!.critical, valueMinor: line.amountMinor, ...cover(line, build.currency, quotations) }));
  const materialMinor = coverageLines.reduce((sum, line) => sum + line.valueMinor, 0);
  const coveredMinor = coverageLines.filter((line) => line.coveredBy).reduce((sum, line) => sum + line.valueMinor, 0);
  const percent = materialMinor === 0 ? null : (coveredMinor / materialMinor) * 100;
  for (const line of coverageLines.filter((entry) => entry.critical && !entry.coveredBy)) {
    failures.push({ rule: 'QUOTE_INVALID', detail: `Critical item ${line.item} is not covered: ${line.reasons.join(' ')}`, remediation: 'Obtain a valid quotation covering it through the order date.' });
  }
  if (percent !== null && percent < COVERAGE_LIMIT_PERCENT) {
    failures.push({ rule: 'QUOTE_INVALID', detail: `Quotations cover ${percent.toFixed(2)}% of material value; ${COVERAGE_LIMIT_PERCENT}% is required.`, remediation: 'Obtain quotations for the uncovered material.' });
  }

  const fullyLoaded = priceOf(build.lines, 'FULLY_LOADED', build.targetMarginPercent);
  const contribution = priceOf(build.lines, 'CONTRIBUTION', build.targetMarginPercent);
  const digest = createHash('sha256')
    .update(JSON.stringify({ version: build.version, quotations: quotations.map((quotation) => [quotation.id, quotation.validUntil, quotation.amountMinor]) }))
    .digest('hex');
  return {
    projectId: ctx.projectId,
    build,
    price: { fullyLoaded, contribution, offered: build.basis === 'FULLY_LOADED' ? fullyLoaded : contribution },
    coverage: { lines: coverageLines, materialMinor, coveredMinor, percent: percent === null ? null : Number(percent.toFixed(2)), limitPercent: COVERAGE_LIMIT_PERCENT },
    status: failures.length === 0 ? 'PASS' : 'HOLD',
    failures,
    digest,
  };
}

export function evaluateOffer(ctx: EngineContext): OfferEvaluation {
  authorise(ctx, 'ESTIMATE_TENDER', 'R', L3);
  return offerEvaluationOf(ctx);
}

export function readComparison(ctx: EngineContext, input: { supplierCostMinor: number; otherCostMinor: number; percent: number }): MarkupComparison {
  authorise(ctx, 'ESTIMATE_TENDER', 'R', L3);
  return compareMarkupAndMargin(input);
}
