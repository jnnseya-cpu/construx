import { authorise, type EngineContext } from '../../engines/context.ts';
import { ordered, peakOf, projectMovements, stressedLoss } from './liquidity.ts';
import { evaluationOf } from './opportunity.ts';
import { offerEvaluationOf } from './pricing.ts';

/**
 * What a bid is worth, as the uploaded specification's C02 asks it shown: the
 * expected value — win probability × expected contribution, less the bid
 * spend — and, beside it and never netted into it, the peak funds the job
 * needs, the credible loss if it goes wrong, and when it pays back.
 *
 * Each figure is read from the module that owns it: the contribution from the
 * price build-up (`pricing.ts`: the offered price less every cost line but
 * allocated overhead), the probability and the bid spend from the opportunity
 * (`opportunity.ts`), and the peak, the stressed loss and the running balance
 * from the project's dated cash movements (`liquidity.ts`). A figure the record
 * cannot give is null with the reason, never zero.
 */

export type Economics = {
  projectId: string;
  offeredPriceMinor: number | null;
  /** The offered price less every cost line but allocated overhead. */
  expectedContributionMinor: number | null;
  winProbabilityPercent: number | null;
  bidSpendMinor: number;
  /** Win probability × expected contribution − bid spend, rounded once. */
  expectedValueMinor: number | null;
  peakFundsMinor: number | null;
  peakDate: string | null;
  /** The loss under the combined stress, before collateral and unapproved recovery. */
  credibleLossMinor: number | null;
  /** The first date after the peak on which the job's running cash balance is back to zero or above. */
  paybackDate: string | null;
  missing: string[];
};

export function economicsOf(ctx: EngineContext): Economics {
  const offer = offerEvaluationOf(ctx);
  const evaluation = evaluationOf(ctx);
  const missing: string[] = [];

  const offeredPriceMinor = offer.price?.offered.priceMinor ?? null;
  const expectedContributionMinor = offer.price ? offer.price.offered.priceMinor - offer.price.contribution.costBaseMinor : null;
  if (!offer.price) missing.push('The price build-up has not been built, so there is no contribution to weigh.');
  const winProbabilityPercent = evaluation.winProbability?.percent ?? null;
  if (winProbabilityPercent === null) missing.push('No win probability has been recorded.');
  const bidSpendMinor = evaluation.bidCostMinor;
  const expectedValueMinor =
    expectedContributionMinor === null || winProbabilityPercent === null ? null : Math.round((winProbabilityPercent * expectedContributionMinor) / 100) - bidSpendMinor;

  const { base, stressed } = projectMovements(ctx, ctx.projectId);
  let peakFundsMinor: number | null = null;
  let peakDate: string | null = null;
  let credibleLossMinor: number | null = null;
  let paybackDate: string | null = null;
  if (base.length === 0) {
    missing.push('No dated cash movements are recorded for the job, so peak funds, credible loss and payback cannot be read.');
  } else {
    const peak = peakOf(base);
    peakFundsMinor = peak.peakMinor;
    peakDate = peak.peakDate;
    credibleLossMinor = stressedLoss(stressed);
    // The running balance, movement by movement in the order they fall; the
    // payback is the first movement after the lowest point that brings it back
    // to zero or above. A job that never goes below zero pays back at once.
    const sequence = ordered(base);
    const balances: number[] = [];
    let running = 0;
    for (const movement of sequence) balances.push((running += movement.amountMinor));
    const lowest = Math.min(...balances);
    if (lowest >= 0) paybackDate = sequence[0]!.date;
    else {
      const lowIndex = balances.indexOf(lowest);
      const back = balances.findIndex((value, index) => index > lowIndex && value >= 0);
      paybackDate = back === -1 ? null : sequence[back]!.date;
    }
    if (paybackDate === null) missing.push('The movements recorded never bring the running balance back to zero: the job does not pay back within them.');
  }

  return { projectId: ctx.projectId, offeredPriceMinor, expectedContributionMinor, winProbabilityPercent, bidSpendMinor, expectedValueMinor, peakFundsMinor, peakDate, credibleLossMinor, paybackDate, missing };
}

export function economics(ctx: EngineContext): Economics {
  authorise(ctx, 'ESTIMATE_TENDER', 'R', { dataSensitivity: 'COMMERCIAL_L3' });
  return economicsOf(ctx);
}
