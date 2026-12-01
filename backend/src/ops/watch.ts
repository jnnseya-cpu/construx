import { statfsSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { config, productionSafetyWarnings } from '../config.ts';
import { counters } from '../api/telemetry.ts';
import { ping, scannerAddress, scannerConfigured } from '../evidence/scanner.ts';
import { entriesByCodePrefix, outboxPosition, queue } from '../notifications/outbox.ts';
import { deliveries } from '../notifications/notify.ts';
import { webhookHealth } from '../billing/stripe.ts';
import { postOpsWebhook } from './opswebhook.ts';
import { issuancesOf } from '../group/issuance.ts';
import type { Platform } from '../platform.ts';
import { backupStanding } from './backup.ts';
import { heartbeatState, type HeartbeatState } from './heartbeat.ts';
import { onCallAt, type OnCallNow } from './oncall.ts';

/**
 * The platform watching its own numbers, and telling somebody.
 *
 * `api/telemetry.ts` has counted requests, authentication failures, policy
 * denials, rate limits and validation rejections since the gateway was built.
 * Nothing read them. `docs/STATE.md` said so plainly — "structured JSON goes to
 * stdout and counters are exposed; nothing collects them" — and a counter nobody
 * reads is a counter that will be wrong for a week before anybody notices.
 *
 * A metrics store and an alerting stack are somebody else's infrastructure and
 * are not going to be built here. What can be built here, and is, is the part
 * that actually matters on a deployment of this size: a handful of rules over
 * the numbers the platform already has, evaluated on a timer, sent to the
 * operator through the outbox that already exists — so an alert survives a
 * process death exactly as a customer notification does.
 *
 * ---
 *
 * ## Rates, not totals
 *
 * The counters are monotonic since boot, which is correct and useless for
 * alerting: after a week, "5% of all requests since boot were 5xx" says nothing
 * about whether anything is wrong now. So each evaluation records the totals it
 * saw and the next one works on the **difference** — a rate over the interval,
 * which is the thing an on-call engineer is actually asking about.
 *
 * The first evaluation after a restart therefore judges nothing. That is
 * deliberate: the alternative is treating everything since boot as one window
 * and firing a false alarm on every deploy.
 *
 * ## A floor under every rate
 *
 * A rule that fires on "100% of requests failed" when one request was made will
 * be muted within a day, and a muted alert is worse than none. Every rate rule
 * carries a minimum sample, and below it the rule reports that it had nothing to
 * judge rather than judging it anyway.
 *
 * ## Transitions, not repetitions
 *
 * An alert fires when a rule *becomes* breached, again if it is still breached
 * after the re-notify interval, and — the part homegrown alerting always forgets
 * — once more when it **recovers**. Somebody woken at three needs to be told it
 * stopped as much as they needed to be told it started.
 *
 * ## Standing conditions are told once
 *
 * The re-notify interval is right for an incident — a 5xx rate that is still
 * high half an hour later is still an incident — and wrong for a condition that
 * cannot clear on its own. An unset environment variable is exactly as unset at
 * 09:30 as it was at 09:00, and an operator told so every thirty minutes was
 * told six hundred times before anybody asked why. A **standing** rule is told
 * when the condition appears, again only when *what is wrong* changes, and once
 * when it clears. It is never repeated on a timer; the position screen is where
 * "still firing" lives.
 *
 * The same six hundred had a second cause: the watch's memory was this process,
 * so every restart forgot it had already spoken and said it again. A standing
 * rule now remembers through the outbox it writes to — the most recent alert or
 * resolution it queued about itself is the durable record of what the operator
 * has been told, and a restart reads it back rather than starting from silence.
 *
 * ## What this is not
 *
 * It is not a metrics store: nothing is retained beyond the last observation.
 * It is not a monitor of anything outside this process — a second instance
 * cannot start anyway (`goldenthread/writerlock.ts`), so there is exactly one
 * process to watch. Shipping logs and metrics somewhere durable is still not
 * built, and `docs/STATE.md` still says so.
 */

export type WatchSeverity = 'WARNING' | 'CRITICAL';

/** The counters this evaluation is judging, as a difference from the last. */
export type Window = {
  requests: number;
  serverErrors: number;
  authFailures: number;
  rateLimited: number;
  validationRejects: number;
  /** Seconds the window covers. Zero on the first evaluation after a restart. */
  seconds: number;
};

export type Observation =
  | { judged: false; because: string }
  | { judged: true; breached: boolean; detail: string; value?: number; threshold?: number };

export type WatchRule = {
  id: string;
  /** What is being measured, in the words of somebody who has to act on it. */
  what: string;
  /** Why it is worth waking somebody for. */
  because: string;
  severity: WatchSeverity;
  /**
   * A condition that does not clear on its own — a setting, an abandoned
   * notice, a daemon that has stopped answering. Told on appearance, on change
   * and on recovery, never on the re-notify timer, and remembered across
   * restarts. Absent means a windowed rule: a rate over the interval, which is
   * a fresh judgement every time and is re-told while the incident lasts.
   */
  standing?: boolean;
  observe: (platform: Platform, window: Window) => Observation | Promise<Observation>;
};

type Transition = 'STARTED' | 'CHANGED' | 'STILL_FIRING' | 'RESOLVED';

const percent = (part: number, whole: number): number => (whole === 0 ? 0 : Number(((part / whole) * 100).toFixed(1)));

export const WATCH_RULES: WatchRule[] = [
  {
    id: 'server_errors',
    what: 'The share of requests answered with a 5xx in the last interval',
    because:
      'A 5xx is the platform failing, not a caller being refused. Denials, validation failures and rate limits are ' +
      '4xx and are the platform working; those are counted separately and do not fire this.',
    severity: 'CRITICAL',
    observe: (_platform, window) => {
      if (window.requests < config.ops.minimumSample) {
        return { judged: false, because: `only ${window.requests} requests in the interval` };
      }
      const value = percent(window.serverErrors, window.requests);
      return {
        judged: true,
        breached: value >= config.ops.serverErrorPercent,
        value,
        threshold: config.ops.serverErrorPercent,
        detail: `${window.serverErrors} of ${window.requests} requests failed (${value}%)`,
      };
    },
  },
  {
    id: 'auth_failures',
    what: 'The share of requests that failed authentication in the last interval',
    because:
      'A sustained rate is somebody working through a credential list. One person mistyping a password is not, ' +
      'which is why this is a rate over an interval rather than a count.',
    severity: 'WARNING',
    observe: (_platform, window) => {
      if (window.requests < config.ops.minimumSample) {
        return { judged: false, because: `only ${window.requests} requests in the interval` };
      }
      const value = percent(window.authFailures, window.requests);
      return {
        judged: true,
        breached: value >= config.ops.authFailurePercent,
        value,
        threshold: config.ops.authFailurePercent,
        detail: `${window.authFailures} of ${window.requests} requests failed authentication (${value}%)`,
      };
    },
  },
  {
    id: 'rate_limiting',
    what: 'How often the rate limiter refused a caller in the last interval',
    because:
      'A burst is normal. A sustained one is either an integration in a retry loop or somebody enumerating, and ' +
      'both are worth looking at before the limits are raised to make the symptom go away.',
    severity: 'WARNING',
    observe: (_platform, window) => ({
      judged: true,
      breached: window.rateLimited >= config.ops.rateLimitedThreshold,
      value: window.rateLimited,
      threshold: config.ops.rateLimitedThreshold,
      detail: `${window.rateLimited} request(s) were rate limited`,
    }),
  },
  {
    id: 'outbox_abandoned',
    what: 'Notices the platform owes somebody and has given up sending',
    because:
      'An abandoned entry is a person who was told they would be told and was not — a payment notice, a permit ' +
      'expiry, a verification code. It is the one failure in this list a customer feels directly.',
    severity: 'CRITICAL',
    standing: true,
    observe: (platform) => {
      const position = outboxPosition(platform);
      return {
        judged: true,
        breached: position.abandoned > 0,
        value: position.abandoned,
        threshold: 0,
        detail:
          position.abandoned === 0
            ? 'Nothing abandoned'
            : `${position.abandoned} notice(s) abandoned after ${config.notifications.maxAttempts} attempts, and ` +
              `${position.queued} still queued`,
      };
    },
  },
  {
    id: 'platform_issues',
    what: 'Server failures captured and grouped that nobody has resolved yet',
    because:
      'Each is a distinct fault in the platform, with where it happened and how often. The rate rule above says ' +
      'that something is failing; this says what, and stays raised until somebody marks it fixed.',
    severity: 'WARNING',
    standing: true,
    observe: (platform) => {
      const open = platform.issues.list().filter((issue) => issue.status === 'OPEN');
      const saturated = platform.issues.saturated();
      return {
        judged: true,
        breached: open.length > 0 || saturated > 0,
        value: open.length,
        threshold: 0,
        detail:
          open.length === 0 && saturated === 0
            ? 'No open platform issue'
            : `${open.length} open: ${open
                .slice(0, 3)
                .map((issue) => `${issue.title} (${issue.count}×)`)
                .join('; ')}${open.length > 3 ? '; …' : ''}${saturated ? ` — ${saturated} occurrence(s) not recorded because the capture limits were reached` : ''}`,
      };
    },
  },
  {
    id: 'scanner_unreachable',
    what: 'Whether the configured signature scanner is answering',
    because:
      'With a scanner configured, ingestion refuses rather than recording an unscanned file as checked — so a ' +
      'scanner that has stopped answering does not corrupt anything, it stops evidence being read at all, and ' +
      'nobody finds out from a screen they were not looking at.',
    severity: 'CRITICAL',
    standing: true,
    observe: async () => {
      if (!scannerConfigured()) {
        return { judged: false, because: 'no signature scanner is configured on this deployment' };
      }
      const reachable = await ping();
      return {
        judged: true,
        breached: !reachable.reachable,
        detail: reachable.reachable
          ? `${scannerAddress()} answered — ${reachable.version}`
          : `${scannerAddress()} did not answer: ${reachable.reason}`,
      };
    },
  },
  {
    id: 'configuration',
    what: 'Settings that make this deployment less safe than it looks',
    because:
      'The same checks the boot banner prints, asked again every interval. A warning printed once at boot is a ' +
      'warning nobody reads three weeks later, and the loudest of them — an in-memory ledger — loses the entire ' +
      'record on the next restart.',
    severity: 'CRITICAL',
    // A setting is exactly as unset at 09:30 as it was at 09:00. Told once,
    // again if a different setting goes wrong, and once when it is fixed.
    standing: true,
    // Reuses `productionSafetyWarnings` rather than restating its rules. One
    // source of truth for what "unsafe" means, read by the boot banner and by
    // this; a second copy here would drift and the drift would be silent.
    //
    // **Only the UNSAFE half raises this.** It used to raise on every string the
    // function returned, which put an unset `AI_PROVIDER_CLEARANCE` — a setting
    // whose absence makes the platform refuse *more* — into a CRITICAL notice
    // sent regardless of notification preferences, under the heading "less safe
    // than it looks". An operator cleared that alert by writing a clearance line
    // that lowered a vendor below the default, which switched off every drawing
    // measurement on the deployment. The alert caused the outage it was
    // ostensibly protecting against.
    //
    // The advisory ones are not hidden: they are on the boot banner, they are on
    // the readiness report, and they are counted in the detail here so a reader
    // of this rule can see there are others. They simply do not wake anybody.
    observe: () => {
      const all = productionSafetyWarnings();
      const unsafe = all.filter((warning) => warning.severity === 'UNSAFE');
      const advisory = all.length - unsafe.length;
      const also = advisory === 0 ? '' : ` (${advisory} advisory setting${advisory === 1 ? '' : 's'} on readiness, none of them a risk)`;
      return {
        judged: true,
        breached: unsafe.length > 0,
        value: unsafe.length,
        threshold: 0,
        detail: unsafe.length === 0 ? `Nothing unsafe${also}` : `${unsafe.map((warning) => warning.text).join('; ')}${also}`,
      };
    },
  },
  {
    id: 'disk_space',
    what: 'Free space on the volume the journal is written to',
    because:
      'The record only grows and the disk does not. A full volume is a journal that refuses its next append, and ' +
      'from that moment every command answers 500 while nothing else looks wrong. Nothing watched it.',
    severity: 'CRITICAL',
    standing: true,
    observe: (platform) => {
      const journal = platform.ledger.journal;
      if (!journal) return { judged: false, because: 'no journal is configured, so there is no volume to watch' };
      let freeMb: number;
      try {
        const stats = statfsSync(dirname(journal.path));
        freeMb = Math.floor((Number(stats.bavail) * Number(stats.bsize)) / 1_048_576);
      } catch (error) {
        return { judged: true, breached: true, detail: `the journal volume could not be read: ${(error as Error).message}` };
      }
      return {
        judged: true,
        breached: freeMb < config.ops.diskFreeMinimumMb,
        value: freeMb,
        threshold: config.ops.diskFreeMinimumMb,
        detail: `${freeMb} MB free on the volume holding ${journal.path}`,
      };
    },
  },
  {
    id: 'journal_size',
    what: 'How large the journal has grown',
    because:
      'Boot reads the whole file and replays every event, so the size of the journal is the length of every future ' +
      'restart and every deploy. Past the threshold it is time to plan snapshots or the Postgres store, rather than ' +
      'to learn the boot time from a deploy that took the site down for it.',
    severity: 'WARNING',
    standing: true,
    observe: (platform) => {
      const journal = platform.ledger.journal;
      if (!journal) return { judged: false, because: 'no journal is configured' };
      let sizeMb: number;
      try {
        sizeMb = Math.floor(statSync(journal.path).size / 1_048_576);
      } catch {
        return { judged: false, because: 'the journal has not been written yet' };
      }
      return {
        judged: true,
        breached: sizeMb >= config.ops.journalMaximumMb,
        value: sizeMb,
        threshold: config.ops.journalMaximumMb,
        detail: `${sizeMb} MB in ${journal.path}, replayed in full at every boot`,
      };
    },
  },
  {
    id: 'backup_offhost',
    what: 'Whether a copy of the record younger than two backup intervals exists off this host',
    because:
      'A copy on the same disk survives a bad deploy and nothing else. A lost volume, a lost host or a ransomware run ' +
      'takes the copies with the original, and the record is the product. Nothing said so until a set was missed.',
    severity: 'CRITICAL',
    standing: true,
    observe: () => {
      const standing = backupStanding();
      if (!standing.judged) return { judged: false, because: standing.detail };
      return { judged: true, breached: standing.breached, detail: standing.detail };
    },
  },
];

export type RuleState = {
  ruleId: string;
  firing: boolean;
  /** When it last changed state. */
  since: string;
  lastDetail: string;
  lastNotifiedAt?: string;
  /** How many times it has fired since boot. A flapping rule is its own finding. */
  firedCount: number;
};

export type WatchReport = {
  at: string;
  window: Window;
  started: string[];
  resolved: string[];
  stillFiring: string[];
  notJudged: Array<{ ruleId: string; because: string }>;
  notified: number;
};

type Totals = { requests: number; serverErrors: number; authFailures: number; rateLimited: number; validationRejects: number };

/** Counter totals right now. `requests_total` is labelled by status. */
function totals(): Totals {
  const requests = counters.read('requests_total');
  return {
    requests: requests.reduce((sum, series) => sum + series.value, 0),
    // Derived from the status label rather than from a second counter, so the
    // two can never disagree about how many requests there were.
    serverErrors: requests
      .filter((series) => String(series.labels.status ?? '').startsWith('5'))
      .reduce((sum, series) => sum + series.value, 0),
    // An expired access token is not a failed credential. A console left open
    // past the fifteen-minute access lifetime sends its next page load with the
    // stale token — a dozen parallel requests, every one refused, then one
    // refresh and every one retried — and that read as "14 of 29 requests
    // failed authentication (48.3%)" to the operator. An attacker cannot
    // produce a validly signed token that has merely expired, so expiry says
    // nothing about credential stuffing and is left out of this rate. It is
    // still counted, and still on the security stream, under its own reason.
    authFailures: counters
      .read('auth_failures_total')
      .filter((series) => String(series.labels.reason ?? '') !== 'TOKEN_EXPIRED')
      .reduce((sum, series) => sum + series.value, 0),
    rateLimited: counters.total('rate_limited_total'),
    validationRejects: counters.total('validation_reject_total'),
  };
}

const states = new Map<string, RuleState>();
let previous: { at: number; totals: Totals } | undefined;

/** Test isolation only. A deployment never forgets what is firing. */
export function resetWatch(): void {
  states.clear();
  previous = undefined;
}

export function watchStates(): RuleState[] {
  return WATCH_RULES.map(
    (rule) =>
      states.get(rule.id) ?? {
        ruleId: rule.id,
        firing: false,
        since: 'never',
        lastDetail: 'not yet evaluated',
        firedCount: 0,
      },
  );
}

/**
 * Look at everything once, and tell somebody about what changed.
 *
 * Every rule is evaluated even after one has fired: an alert about the outbox
 * must not hide a configuration warning behind it, and a report that stops at
 * the first problem is a report somebody has to run twice.
 */
export async function evaluate(platform: Platform, now = new Date()): Promise<WatchReport> {
  const current = totals();
  const at = now.toISOString();

  // The first evaluation after a restart has nothing to compare against. Rate
  // rules see a zero window and decline to judge rather than treating
  // everything since boot as one interval and firing on every deploy.
  const window: Window = previous
    ? {
        requests: current.requests - previous.totals.requests,
        serverErrors: current.serverErrors - previous.totals.serverErrors,
        authFailures: current.authFailures - previous.totals.authFailures,
        rateLimited: current.rateLimited - previous.totals.rateLimited,
        validationRejects: current.validationRejects - previous.totals.validationRejects,
        seconds: Math.max(1, Math.round((now.getTime() - previous.at) / 1000)),
      }
    : { requests: 0, serverErrors: 0, authFailures: 0, rateLimited: 0, validationRejects: 0, seconds: 0 };
  previous = { at: now.getTime(), totals: current };

  const started: string[] = [];
  const resolved: string[] = [];
  const stillFiring: string[] = [];
  const notJudged: Array<{ ruleId: string; because: string }> = [];
  let notified = 0;

  for (const rule of WATCH_RULES) {
    let observation: Observation;
    try {
      observation = await rule.observe(platform, window);
    } catch (error) {
      // A rule that throws is itself a finding, and a silent one would leave
      // the platform reporting "all clear" for a check that never ran.
      observation = { judged: true, breached: true, detail: `The check itself failed: ${(error as Error).message}` };
    }

    if (!observation.judged) {
      notJudged.push({ ruleId: rule.id, because: observation.because });
      continue;
    }

    // What this process remembers, or — for a standing rule after a restart —
    // what the outbox remembers on its behalf.
    const was = states.get(rule.id) ?? recall(platform, rule);
    const wasFiring = was?.firing === true;

    if (observation.breached && !wasFiring) {
      states.set(rule.id, {
        ruleId: rule.id,
        firing: true,
        since: at,
        lastDetail: observation.detail,
        lastNotifiedAt: at,
        firedCount: (was?.firedCount ?? 0) + 1,
      });
      started.push(rule.id);
      notified += send(platform, rule, observation, 'STARTED', at) ? 1 : 0;
      continue;
    }

    if (observation.breached && wasFiring) {
      stillFiring.push(rule.id);
      // A windowed rule is re-told while the incident lasts. A standing one is
      // re-told only when what is wrong has changed — a new unsafe setting, a
      // different reason the scanner is silent — and never because time passed.
      const since = Date.parse(was?.lastNotifiedAt ?? at);
      const dueAgain = rule.standing
        ? observation.detail !== was?.lastDetail
        : now.getTime() - since >= config.ops.renotifyMinutes * 60_000;
      states.set(rule.id, {
        ...was!,
        lastDetail: observation.detail,
        ...(dueAgain ? { lastNotifiedAt: at } : {}),
      });
      if (dueAgain) notified += send(platform, rule, observation, rule.standing ? 'CHANGED' : 'STILL_FIRING', at) ? 1 : 0;
      continue;
    }

    if (!observation.breached && wasFiring) {
      states.set(rule.id, {
        ...was!,
        firing: false,
        since: at,
        lastDetail: observation.detail,
        lastNotifiedAt: at,
      });
      resolved.push(rule.id);
      // The part homegrown alerting forgets. Somebody woken at three needs to
      // be told it stopped as much as they needed to be told it started.
      notified += send(platform, rule, observation, 'RESOLVED', at) ? 1 : 0;
      continue;
    }

    states.set(rule.id, {
      ruleId: rule.id,
      firing: false,
      since: was?.since ?? at,
      lastDetail: observation.detail,
      ...(was?.lastNotifiedAt ? { lastNotifiedAt: was.lastNotifiedAt } : {}),
      firedCount: was?.firedCount ?? 0,
    });
  }

  return { at, window, started, resolved, stillFiring, notJudged, notified };
}

/**
 * What the operator has already been told about a standing rule.
 *
 * Read from the outbox this watch writes to, which is ledger-backed and
 * outlives the process. The most recent alert or resolution queued about the
 * rule is the last thing said; if it was an alert, the condition is on record
 * as firing with that detail, and this process picks up where the last one
 * left off rather than announcing it again. Windowed rules are not recalled —
 * the first evaluation after a restart judges no rate anyway, and a rate that
 * recurs is a fresh incident.
 *
 * How many times it had fired before the restart is not on record here, so a
 * recalled rule counts from one. The flapping count is a within-process
 * observation and says so on the position.
 */
function recall(platform: Platform, rule: WatchRule): RuleState | undefined {
  if (!rule.standing) return undefined;
  const last = entriesByCodePrefix(platform, 'system.watch', Number.MAX_SAFE_INTEGER).find(
    (entry) => entry.payload.rule === rule.id,
  );
  if (!last) return undefined;

  const firing = last.code === 'system.watch_alert';
  const state: RuleState = {
    ruleId: rule.id,
    firing,
    since: String(last.payload.observedAt ?? last.queuedAt),
    lastDetail: String(last.payload.detail ?? ''),
    lastNotifiedAt: last.queuedAt,
    firedCount: firing ? 1 : 0,
  };
  states.set(rule.id, state);
  return state;
}

/**
 * Queue the alert. Through the outbox, so it survives this process dying —
 * which is exactly the circumstance an alert is most likely to be written in.
 *
 * Returns false where there is nobody to tell. A deployment with no operator
 * cannot be alerted, and pretending otherwise would leave the platform
 * reporting alerts sent to nobody.
 */
function send(
  platform: Platform,
  rule: WatchRule,
  observation: Extract<Observation, { judged: true }>,
  transition: Transition,
  at: string,
): boolean {
  const operators = platform.operators();
  if (operators.length === 0) return false;

  // The person on call first, the others copied. An alert that reaches one
  // inbox and nobody else is a single point of failure with a name on it; one
  // that reaches everybody and names nobody is furniture within a week.
  const onCall = onCallAt(platform, new Date(at));
  const ordered = onCall.person
    ? [...operators.filter((operator) => operator.id === onCall.person!.operatorId), ...operators.filter((operator) => operator.id !== onCall.person!.operatorId)]
    : operators;

  queue(platform, {
    code: transition === 'RESOLVED' ? 'system.watch_resolved' : 'system.watch_alert',
    recipients: ordered.map((operator) => ({
      id: operator.id,
      tenantId: 'platform',
      name: operator.name,
      email: operator.email,
    })),
    payload: {
      // `what` and `severity` fill the subject line the catalogue declares, so
      // the alert says what fired in the header rather than only in the body.
      what: rule.what,
      severity: rule.severity,
      rule: rule.id,
      because: rule.because,
      transition,
      detail: observation.detail,
      ...(observation.value !== undefined ? { value: observation.value } : {}),
      ...(observation.threshold !== undefined ? { threshold: observation.threshold } : {}),
      observedAt: at,
      ...(onCall.person ? { onCall: onCall.person.name, onCallEmail: onCall.person.email } : {}),
    },
    branding: {
      clientName: 'CONSTRUX',
      primaryColour: '#ff6600',
      documentReferencePrefix: 'CXA',
      legalFooter: 'CONSTRUX — platform operations',
    },
    actorId: 'system:watch',
    correlationId: `watch-${rule.id}-${at}`,
  });
  void postWebhook(rule, observation, transition, at, onCall);
  return true;
}

/**
 * The second channel.
 *
 * Every alert went through the outbox and the relay it was monitoring, to the
 * operators' mailboxes and nowhere else — so a relay that was down took the
 * alert about the relay down with it. This posts the same alert as JSON to
 * `OPS_ALERT_WEBHOOK_URL`, which is any https endpoint that takes a POST: a
 * Slack or Teams incoming webhook (both read `text`), a PagerDuty events URL,
 * an uptime service. Fire and forget with a short timeout; a failure is
 * recorded on the position rather than thrown, because the alert is already
 * on the outbox and the webhook is the belt to that brace, not the other way
 * round. Never awaited by the evaluation, so a slow endpoint cannot stall it.
 */
export type WebhookState = {
  configured: boolean;
  lastAttemptAt?: string;
  lastStatus?: number;
  lastError?: string;
};

let webhookState: WebhookState = { configured: config.ops.alertWebhookUrl !== '' };

export function alertWebhookState(): WebhookState {
  return { ...webhookState, configured: config.ops.alertWebhookUrl !== '' };
}

async function postWebhook(
  rule: WatchRule,
  observation: Extract<Observation, { judged: true }>,
  transition: Transition,
  at: string,
  onCall?: OnCallNow,
): Promise<void> {
  if (config.ops.alertWebhookUrl === '') return;
  const headline = `${transition === 'RESOLVED' ? 'RESOLVED' : rule.severity}: ${rule.what} — ${observation.detail}`;
  webhookState = { ...webhookState, configured: true, lastAttemptAt: new Date().toISOString() };
  // The POST itself lives in `postOpsWebhook`, shared with the support-report
  // channel; this keeps the watch's own view of what happened to its alerts.
  const result = await postOpsWebhook({
    // `text` is what Slack, Teams, Discord and most uptime services read.
    // The on-call name is in it, so a channel full of people knows whose it is.
    text: `[CONSTRUX] ${headline}${onCall?.person ? ` — on call: ${onCall.person.name}` : ''}`,
    platform: 'CONSTRUX',
    rule: rule.id,
    severity: rule.severity,
    transition,
    what: rule.what,
    because: rule.because,
    detail: observation.detail,
    ...(observation.value !== undefined ? { value: observation.value } : {}),
    ...(observation.threshold !== undefined ? { threshold: observation.threshold } : {}),
    observedAt: at,
    publicBaseUrl: config.publicBaseUrl,
    ...(onCall?.person ? { onCall: { name: onCall.person.name, email: onCall.person.email, until: onCall.until, byOverride: onCall.byOverride } } : {}),
  });
  webhookState =
    result.status !== undefined
      ? { ...webhookState, lastStatus: result.status, ...(result.ok ? { lastError: undefined } : { lastError: result.error }) }
      : { ...webhookState, lastStatus: undefined, lastError: result.error };
}

export type WatchPosition = {
  enabled: boolean;
  intervalSeconds: number;
  /** Nobody to alert. A deployment in this state is watching itself in silence. */
  operators: number;
  firing: RuleState[];
  clear: RuleState[];
  rules: Array<{ id: string; what: string; because: string; severity: WatchSeverity }>;
  /**
   * What the platform actually sent, and what happened to it.
   *
   * This was the gap, and it was not that alerting did not exist — the rules
   * fire and the dispatch is queued. It was that an operator had no way to see
   * whether an alert had ever reached anybody. `/v1/notifications/deliveries`
   * is tenant-scoped and answers 403 to an operator, whose recipients sit under
   * the `platform` tenancy, so the only way to confirm the alerting worked was
   * to read the source.
   *
   * "Was anybody told" is the question an incident review opens with, and a
   * platform that can answer every question except that one is a platform whose
   * alerting nobody has checked.
   */
  /**
   * Alerts the watch has queued, whether or not they have gone out yet.
   *
   * Present the instant a rule fires. `recentAlerts` below is what actually
   * left, and only exists once the outbox has drained — so a position showing
   * deliveries alone shows nothing at the moment somebody is looking.
   */
  raisedAlerts: Array<{
    at: string;
    code: string;
    status: string;
    attempts: number;
    recipients: number;
    lastError?: string;
  }>;
  recentAlerts: Array<{
    at: string;
    code: string;
    channel: string;
    status: string;
    /** The address used, or the reason there was none. Never invented. */
    destination: string;
    /** Which transport answered, so an alert can be traced to a provider. */
    transport: string;
    detail: string;
  }>;
  /**
   * Deliveries recorded but not transmitted, because no relay is configured.
   *
   * Counted separately and named, rather than folded into the total. A
   * deployment with no SMTP host records every alert and sends none — which is
   * correct behaviour and is also an operator who will never be woken.
   */
  recordedNotSent: number;
  /** The channel that is not the mail pipeline, and what happened the last time it was used. */
  webhook: WebhookState;
  /** The dead-man's switch an external monitor listens for, and whether it is being sent. */
  heartbeat: HeartbeatState;
  /** Who the next alert reaches first. Null means everybody and nobody in particular. */
  onCall: OnCallNow;
  /**
   * Enterprise / Group v1.0 §17: the figures the specification names as
   * metrics, each read from what exists — counted, never modelled.
   */
  operational: {
    authorisationDenialsByReason: Array<{ reason: string; count: number }>;
    unreconciledProviderOutcomes: number;
    oldestUnreconciledSeconds: number | null;
    openHolds: number;
    oldestOpenHoldSeconds: number | null;
    frozenWallets: number;
    openPaymentExceptions: number;
    issuanceFailures: number;
    webhookSignatureFailures: number;
    ledgerDiscrepancies: number;
  };
};

/** What is firing, what is clear, and whether anybody would be told. */
function operationalFigures(platform: Platform): WatchPosition['operational'] {
  const now = Date.now();
  const denials = new Map<string, number>();
  for (const series of counters.read('authz_denies_total')) {
    const reason = String(series.labels.policyId ?? 'unknown');
    denials.set(reason, (denials.get(reason) ?? 0) + series.value);
  }
  const wallets = [platform.wallet('platform'), ...platform.tenants().filter((tenant) => tenant.id !== 'platform').map((tenant) => platform.wallet(tenant.id))];
  const holds = wallets.flatMap((wallet) => wallet.openHolds());
  const unresolved = platform.orchestrator.unresolved();
  const age = (iso: string) => Math.floor((now - Date.parse(iso)) / 1000);
  const issuanceFailures = platform
    .tenants()
    .flatMap((tenant) => issuancesOf(platform, tenant.id))
    .filter((issuance) => issuance.status === 'PENDING' && issuance.attempts > 0).length;
  return {
    authorisationDenialsByReason: [...denials.entries()].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count),
    unreconciledProviderOutcomes: unresolved.length,
    oldestUnreconciledSeconds: unresolved.length ? Math.max(...unresolved.map((execution) => age(execution.unresolved?.since ?? execution.startedAt))) : null,
    openHolds: holds.length,
    oldestOpenHoldSeconds: holds.length ? Math.max(...holds.map((hold) => age(hold.createdAt))) : null,
    frozenWallets: wallets.filter((wallet) => wallet.frozen() !== null).length,
    openPaymentExceptions: platform.paymentExceptions().filter((exception) => exception.status === 'OPEN').length,
    issuanceFailures,
    webhookSignatureFailures: webhookHealth().rejected,
    ledgerDiscrepancies: platform.ledger.discrepancies().length,
  };
}

export function watchPosition(platform: Platform): WatchPosition {
  const all = watchStates();
  // The platform's own notices live under the `platform` tenancy, which is why
  // the tenant-scoped delivery route cannot show them to an operator.
  // Both halves, and they answer different questions. `raised` is what the
  // watch queued — present the instant a rule fires, which is when an operator
  // is looking. `delivered` is what actually went out, which only exists once
  // the outbox has drained. Showing deliveries alone would have shown nothing
  // at the moment of the alert; showing queued alone would say "told" when
  // nothing had left the building.
  const raised = entriesByCodePrefix(platform, 'system.watch', 25);
  const alerts = deliveries(platform, 'platform', 200).filter((delivery) => delivery.code.startsWith('system.watch'));
  return {
    enabled: config.ops.watchEnabled,
    intervalSeconds: config.ops.watchIntervalSeconds,
    operators: platform.operators().length,
    firing: all.filter((state) => state.firing),
    clear: all.filter((state) => !state.firing),
    rules: WATCH_RULES.map((rule) => ({
      id: rule.id,
      what: rule.what,
      because: rule.because,
      severity: rule.severity,
    })),
    raisedAlerts: raised.map((entry) => ({
      at: entry.queuedAt,
      code: entry.code,
      status: entry.status,
      attempts: entry.attempts,
      recipients: entry.recipients.length,
      ...(entry.lastError ? { lastError: entry.lastError } : {}),
    })),
    recentAlerts: alerts.map((delivery) => ({
      at: delivery.at,
      code: delivery.code,
      channel: delivery.channel,
      status: delivery.status,
      destination: delivery.destination,
      transport: delivery.transport,
      detail: delivery.detail,
    })),
    recordedNotSent: alerts.filter((delivery) => delivery.status === 'RECORDED').length,
    webhook: alertWebhookState(),
    heartbeat: heartbeatState(),
    onCall: onCallAt(platform),
    operational: operationalFigures(platform),
  };
}

/** Start evaluating on a timer. Returns the stop, for the shutdown path. */
export function startWatch(platform: Platform): () => void {
  if (!config.ops.watchEnabled) return () => {};
  const timer = setInterval(() => {
    void evaluate(platform).catch((error: unknown) => {
      process.stderr.write(`[watch] evaluation failed: ${(error as Error).message}\n`);
    });
  }, config.ops.watchIntervalSeconds * 1000);
  timer.unref();
  return () => clearInterval(timer);
}
