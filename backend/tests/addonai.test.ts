import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { ACUWallet, effectiveMultiplier } from '../src/billing/acu.ts';
import { addonOfTask, aiRateFactor, ADDON_AI_TASKS } from '../src/billing/addonai.ts';
import { config } from '../src/config.ts';
import { AIOrchestrator } from '../src/ai/orchestrator.ts';
import { MODULES } from '../src/identity/modules.ts';
import type { AIProviderAdapter, ProviderRequest, ProviderResponse } from '../src/ai/providers/types.ts';

/**
 * AI work done inside a billed add-on is charged at the add-on rate — twice the
 * rate of the same work outside one, by default — and the quote a person reads
 * before pressing the button and the charge after it are raised at the same rate.
 */

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');

/** The directories that are one billed add-on's code, by module. */
const ADDON_DIRS: Record<string, string> = {
  [join('domain', 'ims')]: 'IMS',
  [join('domain', 'planning')]: 'PLANNING',
  [join('domain', 'subcoord')]: 'SUBCONTRACTOR_COORDINATION',
  [join('domain', 'grid')]: 'GRID_CONNECTION',
  [join('domain', 'contracts')]: 'CONTRACTS_STUDIO',
  [join('domain', 'finance')]: 'FINANCE',
};

async function sources(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await sources(path)));
    else if (entry.name.endsWith('.ts')) out.push(path);
  }
  return out;
}

/** The task type each `runAI` call in a file names: its literal, or a template literal's fixed opening. */
function runTaskTypes(text: string): string[] {
  const found: string[] = [];
  for (const call of text.matchAll(/runAI\(\s*\w+\s*,\s*\{([\s\S]*?)\n\s*\}\s*\)/g)) {
    const match = call[1]!.match(/taskType:\s*(?:'([^']+)'|`([^`$]*))/);
    if (match) found.push(match[1] ?? match[2]!);
  }
  return found;
}

function stubProvider(cost: number): AIProviderAdapter {
  return {
    name: 'OPENAI',
    capability: 'REASONING',
    multimodal: false,
    transmits: true,
    estimateCostMinor: () => cost,
    costAtTokensMinor: () => cost,
    healthy: () => true,
    async execute(request: ProviderRequest): Promise<ProviderResponse> {
      return { provider: 'OPENAI', modelClass: request.modelClass ?? 'default', output: { ok: true }, rawCostMinor: cost, latencyMs: 5 };
    },
  } as AIProviderAdapter;
}

function wallet(): ACUWallet {
  const w = new ACUWallet('tenant-addon-ai');
  w.topUp(1_000_000);
  return w;
}

describe('which AI work is add-on work', () => {
  it('names only billed add-ons, never the owner’s own modules', () => {
    for (const entry of ADDON_AI_TASKS) assert.equal(MODULES[entry.module].billed, true, entry.module);
  });

  it('matches every AI run in an add-on’s own code, and no AI run outside one', async () => {
    const files = await sources(SRC);
    let inside = 0;
    for (const file of files) {
      const path = relative(SRC, file);
      const types = runTaskTypes(await readFile(file, 'utf8'));
      const owner = Object.entries(ADDON_DIRS).find(([dir]) => path.startsWith(dir + sep))?.[1];
      for (const taskType of types) {
        if (owner) {
          inside += 1;
          assert.equal(addonOfTask(taskType), owner, `${path}: ${taskType} is ${owner} work and is not matched`);
        } else {
          assert.equal(addonOfTask(taskType), undefined, `${path}: ${taskType} is ordinary AI work and is charged as an add-on's`);
        }
      }
    }
    assert.ok(inside >= 17, `found ${inside} add-on runs; the reader has stopped seeing them`);
  });

  it('charges add-on work at the configured factor, and everything else at 1', () => {
    assert.equal(config.billing.addonAiRateFactor, 2);
    assert.equal(aiRateFactor('ims_procedure'), 2);
    assert.equal(aiRateFactor('planning_statement'), 2);
    assert.equal(aiRateFactor('coordination_owner_suggestions'), 2);
    assert.equal(aiRateFactor('grid_step:G2:DESIGN:S12'), 2);
    assert.equal(aiRateFactor('contract_prefill'), 2);
    assert.equal(aiRateFactor('finance_close_commentary'), 2);
    assert.equal(aiRateFactor('delay_risk_forecast'), 1);
    assert.equal(aiRateFactor('itt_requirement_extraction_file_text'), 1);
  });
});

describe('the wallet raises add-on work at the add-on rate', () => {
  it('quotes and holds at twice the ordinary rate, and the two agree', () => {
    const w = wallet();
    const base = effectiveMultiplier(0, false);
    const ordinary = w.quote(400);
    const addon = w.quote(400, undefined, undefined, undefined, true, 2);
    assert.equal(ordinary.multiplier, base);
    assert.equal(addon.multiplier, base * 2);
    assert.equal(addon.chargeMinor, Math.ceil(400 * base * 2));
    const hold = w.reserve({ aiRequestId: 'r-1', estimatedRawCostMinor: 400, rateFactor: 2, addon: 'IMS' });
    assert.equal(hold.heldMinor, addon.chargeMinor);
  });

  it('settles at the rate it was held at, and names the add-on on the entry', () => {
    const w = wallet();
    const hold = w.reserve({ aiRequestId: 'r-2', estimatedRawCostMinor: 400, rateFactor: 2, addon: 'PLANNING' });
    const entry = w.settle(hold.holdId, 300, 'OPENAI');
    const base = effectiveMultiplier(0, false);
    assert.equal(entry.effectiveMultiplier, base * 2);
    assert.equal(entry.billedMinor, Math.ceil(300 * base * 2));
    assert.equal(entry.addon, 'PLANNING');
  });

  it('refuses a factor below 1, which would sell an add-on’s AI below the platform’s own', () => {
    assert.throws(() => wallet().reserve({ aiRequestId: 'r-3', estimatedRawCostMinor: 400, rateFactor: 0.5 }), (e) => (e as { code?: string }).code === 'ACU_RATE_INVALID');
  });
});

describe('the orchestrator applies it from the task, in the quote and in the charge', () => {
  const orchestrator = new AIOrchestrator({ reasoning: stubProvider(100), perception: stubProvider(100) });

  it('quotes the same work at twice the price inside an add-on, and says why', () => {
    const ordinary = orchestrator.quote({ capability: 'REASONING', engine: 'RISK_SAFETY', taskType: 'safety_review', wallet: wallet() });
    const addon = orchestrator.quote({ capability: 'REASONING', engine: 'RISK_SAFETY', taskType: 'ims_procedure', wallet: wallet() });
    assert.equal(addon.multiplier, ordinary.multiplier * 2);
    assert.equal(addon.estimatedChargeMinor, Math.ceil(addon.estimatedRawCostMinor * ordinary.multiplier * 2));
    assert.equal(addon.addon, 'IMS');
    assert.equal(addon.addonRateFactor, 2);
    assert.equal(ordinary.addon, undefined);
  });

  it('charges the run at the rate it quoted, and names the add-on on the ledger entry', async () => {
    const w = wallet();
    const quoted = orchestrator.quote({ capability: 'REASONING', engine: 'CONSENT', taskType: 'planning_statement', wallet: w });
    const before = w.snapshot().balanceMinor;
    const run = await orchestrator.execute(
      {
        tenantId: 'tenant-addon-ai',
        projectId: 'project-1',
        engine: 'CONSENT',
        taskType: 'planning_statement',
        capability: 'REASONING',
        userId: 'user-1',
        inputRefs: [],
        request: { task: 'statement', payload: {}, modelClass: 'default' },
        aiPermitted: true,
      },
      w,
    );
    run.settle([]);
    const debit = w.allEntries().find((entry) => entry.type === 'DEBIT')!;
    assert.equal(debit.addon, 'PLANNING');
    assert.equal(debit.effectiveMultiplier, quoted.multiplier);
    assert.equal(before - w.snapshot().balanceMinor, quoted.estimatedChargeMinor, 'the price shown is the price paid');
  });
});
