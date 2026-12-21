import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { AIOrchestrator } from '../src/ai/orchestrator.ts';
import type { AIProviderAdapter, ProviderRequest, ProviderResponse } from '../src/ai/providers/types.ts';
import { createGateway } from '../src/api/gateway.ts';
import { config } from '../src/config.ts';
import * as agent from '../src/domain/fcc/agent.ts';
import * as fccSettings from '../src/domain/fcc/settings.ts';
import { lookupEventType } from '../src/goldenthread/eventTypes.ts';
import { issueTokens } from '../src/identity/auth.ts';
import { classifyEntity } from '../src/identity/entityAccess.ts';
import * as liveCheck from '../src/ops/livecheck.ts';
import { PLATFORM_TENANT_ID, Platform } from '../src/platform.ts';
import { authOf, seedDemoProject, type SeedResult } from '../src/seed.ts';

/**
 * Contract reading measured on real contracts, and the live model check that
 * measures it on the server.
 *
 * The corpus is real clause text from public contracts — the US Federal
 * Acquisition Regulation (public domain) and UK government model contracts
 * (Open Government Licence v3.0) — each extract labelled before any reader was
 * run on it, and split into a half the keyword rules may be tuned on and a
 * half they may not. The rules' figures on the held-out half are pinned here
 * as they are, not as anybody would like them.
 *
 * The live check is driven with a scripted provider that answers as a real one
 * would — mostly right, sometimes paraphrasing a quote, sometimes naming a term
 * that is not there — so the scoring, the quote check, the budget, the wallet
 * it charges and what it publishes can all be held to account.
 */

const corpus = liveCheck.loadCorpus();
const heldOut = corpus.filter((entry) => entry.split === 'HELD_OUT');
const tune = corpus.filter((entry) => entry.split === 'TUNE');
const folded = (value: string) => value.replace(/\s+/g, ' ').trim();

describe('the labelled corpus of real contracts', () => {
  it('holds at least 25 real extracts, with near misses, split into a tuning half and a held-out half', () => {
    assert.ok(corpus.length >= 25, `${corpus.length} extracts`);
    assert.equal(new Set(corpus.map((entry) => entry.id)).size, corpus.length, 'ids are unique');
    assert.ok(heldOut.length >= 12 && tune.length >= 12, `${tune.length} to tune on, ${heldOut.length} held out`);
    const negatives = corpus.filter((entry) => entry.labels.length === 0);
    assert.ok(negatives.length >= 10, `${negatives.length} near misses with no no-go term`);
    assert.ok(heldOut.some((entry) => entry.labels.length === 0) && heldOut.some((entry) => entry.labels.length > 0));
  });

  it('says where each extract came from, under what licence, and when it was taken', () => {
    for (const entry of corpus) {
      const url = new URL(entry.url);
      assert.ok(['www.acquisition.gov', 'www.gov.uk', 'assets.publishing.service.gov.uk'].includes(url.hostname), `${entry.id}: ${entry.url}`);
      if (url.hostname === 'www.acquisition.gov') assert.match(entry.licence, /^Public domain/, entry.id);
      else assert.match(entry.licence, /Open Government Licence v3\.0/, entry.id);
      assert.match(entry.retrieved, /^\d{4}-\d{2}-\d{2}$/, entry.id);
      assert.ok(entry.source && entry.title && entry.text.length >= 80, entry.id);
    }
  });

  it('labels only terms on the no-go list, each with a quote that is in its extract', () => {
    for (const entry of corpus) {
      for (const label of entry.labels) {
        assert.ok(fccSettings.NO_GO_KEYS.includes(label.key), `${entry.id}: ${label.key}`);
        assert.ok(folded(entry.text).includes(folded(label.quote)), `${entry.id}: the label's quote is in the extract`);
      }
    }
  });

  it('scores the keyword rules on the held-out half as they are: 44.4% recall, 57.1% precision', () => {
    // Tuned on the tuning half only (bonds in the plural; "fit for use for the
    // particular purpose"). If either figure moves, the change to the rules
    // was measured here: say so in docs/STATE.md with the new figures.
    const rules = liveCheck.scoreReading(heldOut, liveCheck.rulesRead);
    assert.deepEqual(rules, { contracts: heldOut.length, labelledTerms: 9, found: 4, missed: 5, extra: 3, recallPercent: 44.4, precisionPercent: 57.1 });
    const tuned = liveCheck.scoreReading(tune, liveCheck.rulesRead);
    assert.deepEqual([tuned.recallPercent, tuned.precisionPercent], [100, 100]);
  });

  it('reads a contract the same however its lines are wrapped', () => {
    // Text taken from a PDF arrives wrapped mid-sentence. Wrapping every real
    // extract at PDF widths must not change a single term the rules find, nor
    // the clause it is placed in.
    const wrap = (text: string, width: number): string =>
      text
        .split(/\n/)
        .map((line) => {
          const out: string[] = [];
          let row = '';
          for (const word of line.split(/\s+/).filter(Boolean)) {
            if (row !== '' && row.length + 1 + word.length > width) {
              out.push(row);
              row = word;
            } else row = row === '' ? word : `${row} ${word}`;
          }
          if (row !== '') out.push(row);
          return out.join('\n');
        })
        .join('\n');
    const read = (text: string) => agent.extractTerms(text, fccSettings.NO_GO_KEYS).map((term) => `${term.clauseType}@${term.documentClause ?? '-'}`).sort();
    let brokenLines = 0;
    for (const entry of corpus) {
      const once = read(entry.text);
      for (const width of [60, 72, 80]) {
        const wrapped = wrap(entry.text, width);
        brokenLines += wrapped.split('\n').length - entry.text.split('\n').length;
        assert.deepEqual(read(wrapped), once, `${entry.id} wrapped at ${width}`);
      }
    }
    assert.ok(brokenLines > 100, `the wrapping broke lines (${brokenLines})`);
    // A line that ends in a hyphen joins the next without a space, hyphen kept:
    // "set-" / "off" is set-off, the way the clause was written.
    assert.deepEqual(read('12. The Employer may set-\noff any sum due under any other contract.').map((term) => term.split('@')[0]), read('12. The Employer may set-off any sum due under any other contract.').map((term) => term.split('@')[0]));
  });
});

describe('the model’s terms are checked against the document', () => {
  const contract = '6. Payment\n6.1 Payment is due 30 days after the assessment date.\n7. Set-off\n7.1 The Contractor may set off any sum due under   any other contract between the parties.';
  it('keeps a quote that differs only in whitespace, and drops a paraphrase, an unknown term and a fragment', () => {
    const checked = agent.checkModelTerms(
      contract,
      {
        terms: [
          { key: 'CROSS_CONTRACT_SET_OFF', quote: 'set off any sum due under any other contract' },
          { key: 'CROSS_CONTRACT_SET_OFF', quote: 'may deduct sums owed on other jobs' },
          { key: 'NOT_A_TERM', quote: 'The Contractor may set off any sum' },
          { key: 'PAY_WHEN_PAID', quote: 'any sum' },
        ],
      },
      fccSettings.NO_GO_KEYS,
    );
    assert.deepEqual(checked.found, [{ clauseType: 'CROSS_CONTRACT_SET_OFF', quote: 'set off any sum due under any other contract', documentClause: '7.1' }]);
    assert.equal(checked.dropped.length, 3);
    // A term the company has taken off its list is not read for.
    assert.equal(agent.checkModelTerms(contract, { terms: [{ key: 'CROSS_CONTRACT_SET_OFF', quote: 'set off any sum due under any other contract' }] }, ['PAY_WHEN_PAID']).found.length, 0);
    assert.deepEqual(agent.checkModelTerms(contract, { nonsense: true }, fccSettings.NO_GO_KEYS), { found: [], dropped: [] });
  });

  it('merges with the rules: one term where both found the same clause, labelled with who found it', () => {
    const rules = agent.extractTerms(contract);
    assert.deepEqual(rules.map((term) => term.clauseType), ['CROSS_CONTRACT_SET_OFF']);
    const both = agent.mergeTerms(contract, rules, [{ clauseType: 'CROSS_CONTRACT_SET_OFF', quote: 'set off any sum due under any other contract', documentClause: '7.1' }]);
    assert.deepEqual(both.map((term) => [term.clauseType, term.source]), [['CROSS_CONTRACT_SET_OFF', 'BOTH']]);
    const apart = agent.mergeTerms(contract, rules, [{ clauseType: 'PAY_WHEN_PAID', quote: 'The Contractor may set off any sum', documentClause: '7.1' }]);
    assert.deepEqual(apart.map((term) => [term.clauseType, term.source]), [['CROSS_CONTRACT_SET_OFF', 'RULES'], ['PAY_WHEN_PAID', 'MODEL']]);
  });
});

// --- The live check -----------------------------------------------------------------------------

let platform: Platform;
let seed: SeedResult;
let calls = 0;
let synthetic = false;
let lastRequest: ProviderRequest | undefined;
const saved = { mode: config.ai.mode, commit: config.buildCommit, live: { ...config.fccLiveCheck } };

/** Answers each held-out contract with its labelled terms, except: one paraphrase on the first labelled one, and one term that is not there on the first unlabelled one. */
function answerFor(contract: string): Record<string, unknown> {
  const entry = heldOut.find((candidate) => candidate.text === contract);
  if (!entry) return { terms: [] };
  const firstLabelled = heldOut.find((candidate) => candidate.labels.length > 0)!;
  const firstEmpty = heldOut.find((candidate) => candidate.labels.length === 0)!;
  if (entry.id === firstLabelled.id) return { terms: entry.labels.map((label) => ({ key: label.key, quote: `${label.quote} (as paraphrased)` })) };
  if (entry.id === firstEmpty.id) return { terms: [{ key: 'FITNESS_FOR_PURPOSE', quote: entry.text.slice(0, 60) }] };
  return { terms: entry.labels.map((label) => ({ key: label.key, quote: label.quote })) };
}

const stub: AIProviderAdapter = {
  name: 'OPENAI',
  capability: 'REASONING',
  multimodal: false,
  transmits: true,
  estimateCostMinor: () => 4,
  healthy: () => true,
  async execute(request: ProviderRequest): Promise<ProviderResponse> {
    calls += 1;
    lastRequest = request;
    const contract = String((request.payload as { contract?: string }).contract ?? '');
    return { provider: 'OPENAI', modelClass: 'reasoning-standard', output: synthetic ? { terms: [] } : answerFor(contract), rawCostMinor: 4, latencyMs: 5, confidence: 0.8, ...(synthetic ? { synthetic: true } : {}) };
  },
};

const platformDebits = () => platform.wallet(PLATFORM_TENANT_ID).entries().filter((entry) => entry.type === 'DEBIT').reduce((sum, entry) => sum + entry.billedMinor, 0);
const tenantDebits = () => platform.wallet(seed.tenantId).entries().filter((entry) => entry.type === 'DEBIT').reduce((sum, entry) => sum + entry.billedMinor, 0);
const checkEvents = () => platform.ledger.events({ tenantId: PLATFORM_TENANT_ID }).filter((event) => event.eventType === 'FCC_LIVE_CHECK_RECORDED').length;
const build = (commit: string) => ((config as { buildCommit: string }).buildCommit = commit);

before(async () => {
  platform = new Platform(new AIOrchestrator({ reasoning: stub }));
  seed = await seedDemoProject(platform);
  platform.wallet(seed.tenantId).topUp(100_000, 'A company wallet the check must never touch');
  (config.ai as { mode: string }).mode = 'production';
  Object.assign(config.fccLiveCheck, { enabled: true, budgetMinor: 10_000 });
  build('a1b2c3d4e5f6');
});

after(() => {
  (config.ai as { mode: string }).mode = saved.mode;
  build(saved.commit);
  Object.assign(config.fccLiveCheck, saved.live);
});

describe('the live model check', () => {
  it('is in the catalogues: a system record on the platform, classified as public material', () => {
    const type = lookupEventType('FCC_LIVE_CHECK_RECORDED')!;
    assert.equal(type.entity, 'FccLiveCheck');
    assert.equal(type.aiAllowed, false);
    assert.deepEqual(classifyEntity('FccLiveCheck'), { area: 'PLATFORM_ADMINISTRATION', sensitivity: 'INTERNAL' });
  });

  it('does not run where it is switched off or no real provider is configured, and says which', async () => {
    (config.fccLiveCheck as { enabled: boolean }).enabled = false;
    assert.equal(await liveCheck.runLiveCheck(platform), null);
    assert.equal(liveCheck.publicLiveCheck(platform).thisBuild.outcome, 'NOT_RUN');
    assert.match(liveCheck.publicLiveCheck(platform).thisBuild.explanation, /switched off/);
    (config.fccLiveCheck as { enabled: boolean }).enabled = true;
    (config.ai as { mode: string }).mode = 'local';
    assert.equal(await liveCheck.runLiveCheck(platform), null);
    assert.match(liveCheck.publicLiveCheck(platform).thisBuild.explanation, /No real AI provider is configured/);
    (config.ai as { mode: string }).mode = 'production';
    assert.equal(liveCheck.publicLiveCheck(platform).thisBuild.outcome, 'PENDING');
    assert.equal(liveCheck.publicLiveCheck(platform).latestMeasured, null, 'nothing measured, so no figure');
    assert.equal(calls, 0);
  });

  it('waits, without calling or charging, while the platform wallet cannot carry it — once per reason', async () => {
    const events = checkEvents();
    const record = (await liveCheck.runLiveCheck(platform))!;
    assert.equal(record.status, 'WAITING');
    assert.equal(record.reason, 'WALLET_CANNOT_CARRY');
    assert.equal(calls, 0);
    assert.equal(checkEvents(), events + 1);
    await liveCheck.runLiveCheck(platform);
    assert.equal(checkEvents(), events + 1, 'the same wait is not written twice');
    const shown = liveCheck.publicLiveCheck(platform).thisBuild;
    assert.equal(shown.outcome, 'WAITING');
    assert.match(shown.explanation, /Fund it from SEO & content/);
    assert.equal(shown.contractReading, null);
  });

  it('once funded: a real model reads every held-out contract, scored against the labels, paid by the platform alone', async () => {
    platform.wallet(PLATFORM_TENANT_ID).topUp(50_000, 'Funding the live check');
    const tenantBefore = tenantDebits();
    const platformBefore = platformDebits();
    const record = (await liveCheck.runLiveCheck(platform))!;
    assert.equal(record.status, 'MEASURED', JSON.stringify(record.failures));
    assert.equal(record.reason, 'ALL_READ');
    assert.equal(record.commit, 'a1b2c3d4e5f6');
    assert.equal(record.realModelAnswered, true);
    assert.equal(calls, heldOut.length, 'one metered call per held-out contract');
    assert.equal(record.calls, heldOut.length);
    assert.equal(platformDebits() - platformBefore, record.chargedMinor, 'the record says what the platform wallet was charged');
    assert.ok(record.chargedMinor > 0);
    assert.equal(tenantDebits(), tenantBefore, 'no company’s wallet is charged');
    assert.deepEqual(record.providers, ['OPENAI'], 'kept for the operator');
    // What was sent is what a company's contract reading sends.
    assert.deepEqual({ task: lastRequest!.task, responseSchema: lastRequest!.responseSchema }, (({ task, responseSchema }) => ({ task, responseSchema }))(agent.modelTermsRequest(heldOut.at(-1)!.text, fccSettings.NO_GO_KEYS)));

    // The scores, worked out independently of the check.
    const firstLabelled = heldOut.find((entry) => entry.labels.length > 0)!;
    const firstEmpty = heldOut.find((entry) => entry.labels.length === 0)!;
    const modelRead = (entry: liveCheck.CorpusEntry) => (entry.id === firstLabelled.id ? new Set<string>() : entry.id === firstEmpty.id ? new Set(['FITNESS_FOR_PURPOSE']) : new Set(entry.labels.map((label) => label.key as string)));
    const modelAlone = liveCheck.scoreReading(heldOut, modelRead);
    assert.deepEqual(record.reading!.modelAlone, modelAlone);
    assert.equal(modelAlone.missed, firstLabelled.labels.length, 'the paraphrased quote was dropped, so its term was missed');
    assert.equal(modelAlone.extra, 1);
    assert.deepEqual(record.reading!.rulesAlone, liveCheck.scoreReading(heldOut, liveCheck.rulesRead));
    assert.deepEqual(record.reading!.modelAndRules, liveCheck.scoreReading(heldOut, (entry) => new Set([...modelRead(entry), ...liveCheck.rulesRead(entry)])));
    assert.equal(record.reading!.quotesNotInDocument, firstLabelled.labels.length);
    assert.equal(record.reading!.contracts, heldOut.length);
  });

  it('runs once a build: the same build is not measured again, a new one is', async () => {
    const before = calls;
    const again = (await liveCheck.runLiveCheck(platform))!;
    assert.equal(again.status, 'MEASURED');
    assert.equal(calls, before, 'nothing sent for a build already measured');
    build('0f9e8d7c6b5a');
    assert.equal(liveCheck.publicLiveCheck(platform).thisBuild.outcome, 'PENDING');
    assert.equal(liveCheck.publicLiveCheck(platform).latestMeasured!.commit, 'a1b2c3d4e5f6', 'the last measured figure still stands');
    const next = (await liveCheck.runLiveCheck(platform))!;
    assert.equal(next.commit, '0f9e8d7c6b5a');
    assert.equal(calls, before + heldOut.length);
  });

  it('stops before a call whose estimate would take the build past its budget, and says the figures cover what it read', async () => {
    build('budget0000001');
    // The platform wallet's runs are now measured, so the estimate is what one call has cost.
    const quote = platform.orchestrator.quote({ capability: 'REASONING', engine: 'RESOURCE_COST', taskType: agent.CONTRACT_TERMS_TASK, wallet: platform.wallet(PLATFORM_TENANT_ID), projectId: `${PLATFORM_TENANT_ID}-governance`, inputRefs: [{ refType: 'FccLiveCheck', refId: 'x' }] });
    (config.fccLiveCheck as { budgetMinor: number }).budgetMinor = quote.estimatedChargeMinor * 3;
    const before = calls;
    const record = (await liveCheck.runLiveCheck(platform))!;
    assert.equal(record.status, 'PARTIAL');
    assert.equal(record.reason, 'BUDGET_REACHED');
    assert.equal(calls - before, 3);
    assert.ok(record.chargedMinor <= config.fccLiveCheck.budgetMinor);
    assert.equal(record.reading!.contracts, 3);
    assert.match(liveCheck.publicLiveCheck(platform).thisBuild.explanation, /stopped at its budget/);
    // A partial measure is still a measure of a build: not run again.
    await liveCheck.runLiveCheck(platform);
    assert.equal(calls - before, 3);
    (config.fccLiveCheck as { budgetMinor: number }).budgetMinor = 10_000;
  });

  it('records a provider that only the stand-in answers for as failed, after one call and with no charge', async () => {
    build('synthetic0001');
    synthetic = true;
    const before = calls;
    const spent = platformDebits();
    const record = (await liveCheck.runLiveCheck(platform))!;
    assert.equal(record.status, 'FAILED');
    assert.equal(record.reason, 'NO_REAL_MODEL');
    assert.equal(record.realModelAnswered, false);
    assert.equal(record.reading, null);
    assert.equal(calls - before, 1, 'a failing provider is not asked seventeen more times');
    assert.equal(platformDebits(), spent);
    const events = checkEvents();
    await liveCheck.runLiveCheck(platform);
    assert.equal(checkEvents(), events, 'a failure that repeats is not written again');
    synthetic = false;
    // Tried again later, it measures.
    const recovered = (await liveCheck.runLiveCheck(platform))!;
    assert.equal(recovered.status, 'MEASURED');
  });

  it('publishes outcomes and percentages only: no provider, no clause, no company', () => {
    const shown = liveCheck.publicLiveCheck(platform);
    const json = JSON.stringify(shown);
    assert.ok(!json.includes('OPENAI'), 'no provider is named');
    for (const entry of corpus) for (const label of entry.labels) assert.ok(!json.includes(label.quote), 'no clause text');
    assert.ok(!json.includes(seed.tenantId));
    assert.deepEqual(Object.keys(shown.thisBuild).sort(), ['checkedAt', 'commit', 'contractReading', 'explanation', 'outcome', 'realModelAnswered']);
    assert.deepEqual(Object.keys(shown.thisBuild.contractReading!).sort(), [
      'contractsAre',
      'keywordRulesAlone',
      'labelledTermsInThem',
      'labelsWrittenBy',
      'modelAlone',
      'modelAndKeywordRulesTogether',
      'modelTermsDroppedBecauseTheirQuoteIsNotInTheDocument',
      'realPublicContractsRead',
    ]);
    assert.match(shown.thisBuild.contractReading!.labelsWrittenBy, /AI coding agent .* not reviewed by a lawyer/i);
  });

  it('is on /readyz without signing in, and on the assistant for a company', async () => {
    const server = createGateway(platform);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      const ready = await fetch(`${base}/readyz`);
      assert.equal(ready.status, 200);
      const body = (await ready.json()) as { commit: string; liveModelCheck: ReturnType<typeof liveCheck.publicLiveCheck> };
      assert.equal(body.liveModelCheck.thisBuild.outcome, 'MEASURED');
      assert.equal(body.liveModelCheck.thisBuild.realModelAnswered, true);
      assert.ok(!JSON.stringify(body).includes('OPENAI'));
      const owner = platform.users(seed.tenantId).find((user) => user.id === seed.users.owner!.id)!;
      const auth = authOf(platform, owner.id);
      const token = issueTokens({ actorId: auth.actorId, tenantId: auth.tenantId, roles: auth.roles, mfaSatisfied: true }).accessToken;
      const overview = await fetch(`${base}/v1/fcc/agent`, { headers: { authorization: `Bearer ${token}` } });
      assert.equal(overview.status, 200);
      const shown = ((await overview.json()) as { contractReadingMeasured: liveCheck.PublishedCheck }).contractReadingMeasured;
      assert.equal(shown.commit, 'synthetic0001');
      assert.equal(shown.contractReading!.realPublicContractsRead, heldOut.length);
    } finally {
      server.close();
    }
  });
});
