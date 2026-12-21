import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from '../config.ts';
import { ulid } from '../core/ids.ts';
import { checkModelTerms, CONTRACT_TERMS_TASK, extractTerms, modelTermsRequest } from '../domain/fcc/agent.ts';
import { NO_GO_KEYS, type NoGoKey } from '../domain/fcc/settings.ts';
import { runAI, write, type EngineContext } from '../engines/context.ts';
import type { AuthContext } from '../identity/auth.ts';
import { scopesForRoles } from '../identity/scopes.ts';
import { PLATFORM_TENANT_ID, type Platform } from '../platform.ts';

/**
 * The live model check: proof, on the server itself, that a real model
 * answers through the platform's metered path, and a measure of how well the
 * Financial Control Centre reads contracts with it.
 *
 * Once per build (the running commit), shortly after boot and only where a
 * real provider is configured, the server has a real model read each contract
 * in the held-out half of the labelled corpus — real clauses from public
 * contracts, stored with their source, licence and retrieval date in
 * `backend/tests/fixtures/fcc-real-contracts.json` — exactly as a company's
 * contract reading does (`modelTermsRequest`, `checkModelTerms`). Each
 * contract is one metered call. It scores the model's terms, the keyword
 * rules' and the two together against the labels and records the outcome on
 * the ledger as `FCC_LIVE_CHECK_RECORDED`.
 *
 * **The platform pays.** It runs on the platform's own tenancy, so the charge
 * lands on the platform wallet (funded from SEO & content), never a company's,
 * and it stops before a call whose estimate would take the build's spend past
 * `config.fccLiveCheck.budgetMinor`. A wallet that cannot carry the first call
 * is recorded as waiting and retried without a charge.
 *
 * **What is published** (`/readyz`, and the Assistant panel's line) is the
 * outcome, the counts and the percentages. Never a provider's name, never a
 * clause, never anything of a company's: the providers and the raw failures
 * stay on the ledger record for the operator.
 */

export const LIVE_CHECK_ENTITY = 'FccLiveCheck';
export const LIVE_CHECK_ACTOR = 'system:fcc-live-check';
const PROJECT = `${PLATFORM_TENANT_ID}-governance`;
const CORPUS_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'tests', 'fixtures', 'fcc-real-contracts.json');

export type CorpusEntry = {
  id: string;
  split: 'TUNE' | 'HELD_OUT';
  source: string;
  url: string;
  licence: string;
  retrieved: string;
  title: string;
  text: string;
  labels: Array<{ key: NoGoKey; quote: string }>;
  note: string;
};

/** The labelled corpus. Read from disk each time: it is small, and the check runs once a build. */
export function loadCorpus(path = CORPUS_PATH): CorpusEntry[] {
  return JSON.parse(readFileSync(path, 'utf8')) as CorpusEntry[];
}

export type ReadingScore = { contracts: number; labelledTerms: number; found: number; missed: number; extra: number; recallPercent: number | null; precisionPercent: number | null };

const percent = (part: number, whole: number) => (whole === 0 ? null : Math.round((part / whole) * 1000) / 10);

/**
 * Recall and precision over a set of contracts, counted per contract and term:
 * a labelled term the reader named is found, one it did not name is missed,
 * and a term it named that is not labelled is extra.
 */
export function scoreReading(entries: CorpusEntry[], predicted: (entry: CorpusEntry) => ReadonlySet<string>): ReadingScore {
  let found = 0;
  let missed = 0;
  let extra = 0;
  let labelledTerms = 0;
  for (const entry of entries) {
    const want = new Set(entry.labels.map((label) => label.key as string));
    const got = predicted(entry);
    labelledTerms += want.size;
    for (const key of want) if (got.has(key)) found += 1; else missed += 1;
    for (const key of got) if (!want.has(key)) extra += 1;
  }
  return { contracts: entries.length, labelledTerms, found, missed, extra, recallPercent: percent(found, found + missed), precisionPercent: percent(found, found + extra) };
}

/** The keyword rules' terms in one contract, read for every no-go term. */
export const rulesRead = (entry: CorpusEntry): Set<string> => new Set(extractTerms(entry.text, NO_GO_KEYS).map((term) => term.clauseType));

/** Why a check stands where it does. Published as words chosen here, never as a provider's own message. */
export type LiveCheckReason = 'ALL_READ' | 'BUDGET_REACHED' | 'SOME_CALLS_FAILED' | 'NO_REAL_MODEL' | 'WALLET_CANNOT_CARRY' | 'NOT_CLEARED' | 'BUDGET_TOO_SMALL';
export type LiveCheckStatus = 'MEASURED' | 'PARTIAL' | 'FAILED' | 'WAITING';

export type LiveCheckRecord = {
  id: string;
  commit: string;
  checkedAt: string;
  status: LiveCheckStatus;
  reason: LiveCheckReason;
  realModelAnswered: boolean;
  calls: number;
  chargedMinor: number;
  budgetMinor: number;
  heldOutContracts: number;
  /** For the operator only: the vendors that answered, and what failed in their words. Never published. */
  providers: string[];
  failures: string[];
  reading: null | {
    contracts: number;
    labelledTerms: number;
    modelAndRules: ReadingScore;
    modelAlone: ReadingScore;
    rulesAlone: ReadingScore;
    quotesNotInDocument: number;
  };
};

const EXPLANATION: Record<LiveCheckReason, string> = {
  ALL_READ: 'A real model read every held-out public contract through the platform’s metered path.',
  BUDGET_REACHED: 'A real model read some of the held-out public contracts; the check stopped at its budget, so the figures are over the contracts it read.',
  SOME_CALLS_FAILED: 'A real model read some of the held-out public contracts; the calls for the others failed, so the figures are over the contracts it read.',
  NO_REAL_MODEL: 'No real model answered: the configured provider refused or failed the first call. It is tried again later.',
  WALLET_CANNOT_CARRY: 'Waiting: the platform’s own wallet cannot carry the check. Fund it from SEO & content; it is tried again without a charge.',
  NOT_CLEARED: 'Waiting: no configured provider is cleared for the material the check sends, so nothing was called.',
  BUDGET_TOO_SMALL: 'Waiting: one call is estimated above the check’s budget (FCC_LIVE_CHECK_BUDGET_MINOR), so nothing was called.',
};

function systemAuth(): AuthContext {
  return {
    actorId: LIVE_CHECK_ACTOR,
    tenantId: PLATFORM_TENANT_ID,
    roles: ['PLATFORM_ADMIN'],
    scopes: scopesForRoles(['PLATFORM_ADMIN']),
    tokenId: `fcc-live-check-${ulid()}`,
    mfaSatisfied: true,
    regulatorAiEnabled: false,
    expiresAt: Math.floor(Date.now() / 1000) + 600,
  };
}

const commitOf = () => config.buildCommit || 'unknown';
const idOf = (commit: string) => `fcc-live-check-${commit}`;
const refOf = (id: string) => ({ refType: LIVE_CHECK_ENTITY, refId: id });

function recordsOf(platform: Platform): LiveCheckRecord[] {
  return platform.ledger
    .list(PROJECT, LIVE_CHECK_ENTITY)
    .filter((record) => record.tenantId === PLATFORM_TENANT_ID)
    .map((record) => record.state as unknown as LiveCheckRecord);
}

/** Why the check would not run on this server at all, or null where it would. */
export function notRunReason(platform: Platform): string | null {
  if (!config.fccLiveCheck.enabled) return 'The live model check is switched off on this server.';
  if (config.ai.mode === 'local' || platform.orchestrator.transmittingProviders().length === 0) return 'No real AI provider is configured on this server, so no model has been called.';
  return null;
}

function save(ctx: EngineContext, state: LiveCheckRecord): LiveCheckRecord {
  write(ctx, {
    eventType: 'FCC_LIVE_CHECK_RECORDED',
    entity: refOf(state.id),
    nextState: state as unknown as Record<string, unknown>,
    actor: { refType: 'System', refId: 'fcc-live-check' },
    reason: `Live model check for ${state.commit.slice(0, 12)}: ${state.status.toLowerCase()} (${state.reason.toLowerCase()})`,
  });
  return state;
}

let running: Promise<LiveCheckRecord | null> | null = null;

/**
 * Run this build's check, unless it has been done. Returns the record as it
 * stands, or null where the check does not run here (switched off, no real
 * provider). Safe to call repeatedly: a build measured, or partly measured, is
 * never measured again; one waiting or failed is tried again.
 */
export function runLiveCheck(platform: Platform): Promise<LiveCheckRecord | null> {
  if (!running) running = check(platform).finally(() => (running = null));
  return running;
}

async function check(platform: Platform): Promise<LiveCheckRecord | null> {
  if (notRunReason(platform)) return null;
  const commit = commitOf();
  const id = idOf(commit);
  const ref = refOf(id);
  const existing = platform.ledger.get(ref)?.state as unknown as LiveCheckRecord | undefined;
  if (existing && (existing.status === 'MEASURED' || existing.status === 'PARTIAL')) return existing;

  const ctx = platform.context(systemAuth(), PROJECT, { source: 'SYSTEM', correlationId: `fcc-live-check-${ulid()}` });
  const heldOut = loadCorpus().filter((entry) => entry.split === 'HELD_OUT');
  const budgetMinor = config.fccLiveCheck.budgetMinor;
  const base = { id, commit, budgetMinor, heldOutContracts: heldOut.length };
  const quoteFor = (entry: CorpusEntry) =>
    ctx.orchestrator.quote({ capability: 'REASONING', engine: 'RESOURCE_COST', taskType: CONTRACT_TERMS_TASK, wallet: ctx.wallet, projectId: PROJECT, inputRefs: [ref], inputText: entry.text });

  // Not attempted: recorded once per reason, retried later, nothing charged.
  const waiting = (reason: LiveCheckReason): LiveCheckRecord => {
    if (existing && existing.status === 'WAITING' && existing.reason === reason) return existing;
    return save(ctx, { ...base, checkedAt: new Date().toISOString(), status: 'WAITING', reason, realModelAnswered: false, calls: 0, chargedMinor: 0, providers: [], failures: [], reading: null });
  };
  const first = quoteFor(heldOut[0]!);
  if (!first.disclosure.leavesPlatform) return waiting('NOT_CLEARED');
  if (!first.affordable) return waiting('WALLET_CANNOT_CARRY');
  if (first.estimatedChargeMinor > budgetMinor) return waiting('BUDGET_TOO_SMALL');

  const read: Array<{ entry: CorpusEntry; model: Set<string>; dropped: number }> = [];
  const providers = new Set<string>();
  const failures: string[] = [];
  let chargedMinor = 0;
  let calls = 0;
  let stopped: LiveCheckReason | null = null;
  for (const entry of heldOut) {
    if (chargedMinor + quoteFor(entry).estimatedChargeMinor > budgetMinor) {
      stopped = 'BUDGET_REACHED';
      break;
    }
    let checked: ReturnType<typeof checkModelTerms> | undefined;
    try {
      calls += 1;
      const result = await runAI(ctx, {
        engine: 'RESOURCE_COST',
        taskType: CONTRACT_TERMS_TASK,
        capability: 'REASONING',
        inputRefs: [ref],
        requireModel: { code: 'FCC_LIVE_CHECK_NO_REAL_MODEL', message: 'Only the local stand-in answered.' },
        request: modelTermsRequest(entry.text, NO_GO_KEYS),
        toWrites: (output) => {
          checked = checkModelTerms(entry.text, output, NO_GO_KEYS);
          return [];
        },
      });
      chargedMinor += result.acuConsumed;
      providers.add(result.provider);
      read.push({ entry, model: new Set((checked?.found ?? []).map((term) => term.clauseType)), dropped: checked?.dropped.length ?? 0 });
    } catch (error) {
      failures.push(`${entry.id}: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300));
      // A provider that fails the first call is not asked seventeen more times.
      if (read.length === 0) break;
    }
  }

  const readEntries = read.map((entry) => entry.entry);
  const modelOf = new Map(read.map((entry) => [entry.entry.id, entry.model]));
  const model = (entry: CorpusEntry) => modelOf.get(entry.id) ?? new Set<string>();
  const status: LiveCheckStatus = read.length === 0 ? 'FAILED' : read.length === heldOut.length ? 'MEASURED' : 'PARTIAL';
  const reason: LiveCheckReason = status === 'FAILED' ? 'NO_REAL_MODEL' : status === 'MEASURED' ? 'ALL_READ' : (stopped ?? 'SOME_CALLS_FAILED');
  if (status === 'FAILED' && existing?.status === 'FAILED') return existing;
  return save(ctx, {
    ...base,
    checkedAt: new Date().toISOString(),
    status,
    reason,
    realModelAnswered: read.length > 0,
    calls,
    chargedMinor,
    providers: [...providers],
    failures: failures.slice(0, 20),
    reading:
      read.length === 0
        ? null
        : {
            contracts: read.length,
            labelledTerms: readEntries.reduce((sum, entry) => sum + entry.labels.length, 0),
            modelAndRules: scoreReading(readEntries, (entry) => new Set([...model(entry), ...rulesRead(entry)])),
            modelAlone: scoreReading(readEntries, model),
            rulesAlone: scoreReading(readEntries, rulesRead),
            quotesNotInDocument: read.reduce((sum, entry) => sum + entry.dropped, 0),
          },
  });
}

// --- What is published ----------------------------------------------------------------------

const rates = (score: ReadingScore) => ({ recallPercent: score.recallPercent, precisionPercent: score.precisionPercent });

export type PublishedCheck = {
  commit: string;
  checkedAt: string | null;
  outcome: LiveCheckStatus | 'NOT_RUN' | 'PENDING';
  explanation: string;
  realModelAnswered: boolean;
  contractReading: null | {
    realPublicContractsRead: number;
    labelledTermsInThem: number;
    modelAndKeywordRulesTogether: { recallPercent: number | null; precisionPercent: number | null };
    modelAlone: { recallPercent: number | null; precisionPercent: number | null };
    keywordRulesAlone: { recallPercent: number | null; precisionPercent: number | null };
    modelTermsDroppedBecauseTheirQuoteIsNotInTheDocument: number;
    contractsAre: string;
    labelsWrittenBy: string;
  };
};

const CONTRACTS_ARE = 'Clauses from public contracts: the US Federal Acquisition Regulation (public domain) and UK government model contracts (Open Government Licence v3.0), held out from any tuning of the keyword rules.';
const LABELS_BY = 'The AI coding agent that built this check, before any reader was run on them. Not reviewed by a lawyer.';

function published(record: LiveCheckRecord): PublishedCheck {
  return {
    commit: record.commit,
    checkedAt: record.checkedAt,
    outcome: record.status,
    explanation: EXPLANATION[record.reason],
    realModelAnswered: record.realModelAnswered,
    contractReading: record.reading
      ? {
          realPublicContractsRead: record.reading.contracts,
          labelledTermsInThem: record.reading.labelledTerms,
          modelAndKeywordRulesTogether: rates(record.reading.modelAndRules),
          modelAlone: rates(record.reading.modelAlone),
          keywordRulesAlone: rates(record.reading.rulesAlone),
          modelTermsDroppedBecauseTheirQuoteIsNotInTheDocument: record.reading.quotesNotInDocument,
          contractsAre: CONTRACTS_ARE,
          labelsWrittenBy: LABELS_BY,
        }
      : null,
  };
}

/**
 * The check as anybody may read it: this build's, and the latest that a real
 * model measured (which may be an earlier build's). No provider, no clause, no
 * company's data — only what `published` copies across.
 */
export function publicLiveCheck(platform: Platform): { thisBuild: PublishedCheck; latestMeasured: PublishedCheck | null } {
  const commit = commitOf();
  const records = recordsOf(platform);
  const mine = records.find((record) => record.id === idOf(commit));
  const notRun = notRunReason(platform);
  const thisBuild: PublishedCheck = mine
    ? published(mine)
    : { commit, checkedAt: null, outcome: notRun ? 'NOT_RUN' : 'PENDING', explanation: notRun ?? 'Scheduled to run shortly after this build started.', realModelAnswered: false, contractReading: null };
  const measured = records.filter((record) => record.reading !== null).sort((a, b) => b.checkedAt.localeCompare(a.checkedAt))[0];
  return { thisBuild, latestMeasured: measured ? published(measured) : null };
}

/** After boot, and then every `retryMinutes` until this build is measured. Unref'd: it never holds the process open. */
export function startLiveCheck(platform: Platform): () => void {
  if (notRunReason(platform)) return () => {};
  const attempt = () => {
    void runLiveCheck(platform).catch((error: unknown) => {
      process.stderr.write(`[fcc-live-check] failed: ${error instanceof Error ? error.message : String(error)}\n`);
    });
  };
  const first = setTimeout(attempt, Math.max(0, config.fccLiveCheck.delaySeconds) * 1000);
  first.unref();
  const retry = config.fccLiveCheck.retryMinutes > 0 ? setInterval(attempt, config.fccLiveCheck.retryMinutes * 60_000) : undefined;
  retry?.unref();
  return () => {
    clearTimeout(first);
    if (retry) clearInterval(retry);
  };
}
