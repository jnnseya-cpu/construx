import { config } from '../config.ts';
import type { ModuleId } from '../identity/modules.ts';

/**
 * Which AI work is add-on work, and what it costs.
 *
 * AI run inside a billed add-on is charged at `config.billing.addonAiRateFactor`
 * times the rate the same account would pay for ordinary AI work. The rule needs
 * one answer to "is this run add-on work", read in exactly two places — the quote a
 * person sees before pressing the button and the reservation the run is charged
 * against (`ai/orchestrator.ts`) — so the price shown is the price paid.
 *
 * The answer is the task type, because both places have it and neither has
 * anything else that says which module a run belongs to: an engine is shared (the
 * management system's agents run on the safety engine, the coordination assistant
 * on the planning one), and a flag passed by each caller would be one more thing a
 * new agent could forget. Every add-on names its runs with its own prefix, and
 * `tests/addonai.test.ts` reads the source to hold that true both ways: every run in
 * an add-on's code is matched here, and no run outside one is.
 *
 * ETABLIX and Bid-On are not here: they are the platform owner's own and never
 * billed. Treasury & Earned Value runs no AI.
 */
export const ADDON_AI_TASKS: ReadonlyArray<{ module: ModuleId; prefix: string }> = [
  { module: 'IMS', prefix: 'ims_' },
  { module: 'PLANNING', prefix: 'planning_' },
  { module: 'SUBCONTRACTOR_COORDINATION', prefix: 'coordination_' },
  { module: 'GRID_CONNECTION', prefix: 'grid_step:' },
  { module: 'CONTRACTS_STUDIO', prefix: 'contract_prefill' },
  { module: 'FINANCE', prefix: 'finance_' },
];

/** The billed add-on a run of this task type belongs to, or undefined for ordinary AI work. */
export function addonOfTask(taskType: string): ModuleId | undefined {
  return ADDON_AI_TASKS.find((entry) => taskType.startsWith(entry.prefix))?.module;
}

/** The factor this run's AI rate is multiplied by: the add-on rate for add-on work, 1 otherwise. */
export function aiRateFactor(taskType: string): number {
  return addonOfTask(taskType) ? config.billing.addonAiRateFactor : 1;
}
