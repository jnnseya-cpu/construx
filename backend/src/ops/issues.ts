import { sha256 } from '../core/canonical.ts';
import { DomainError } from '../core/errors.ts';
import { ulid } from '../core/ids.ts';
import type { GoldenThreadLedger } from '../goldenthread/ledger.ts';

/**
 * Every server failure, caught and grouped without anybody having to report it.
 *
 * The watch already counts 5xx responses and alerts on the rate; the support
 * queue takes a report when a person files one. What neither did was say *which*
 * failure: a 500 on "Add a person" and a 500 in the invoice run were the same
 * number on a chart, and the cause went to stderr against a reference somebody
 * had to quote back. This register groups each failure by where it happened —
 * the route, the error's kind, and the functions it passed through — so each
 * distinct fault is one issue with a count, first and last seen, and the
 * references of its latest occurrences.
 *
 * **What it holds is safe to hand to anybody fixing the code.** Never the request
 * body, never a raw path (which carries record ids), never a tenancy, person or
 * record id. The error's message is kept only after anything that looks like
 * data — quoted text, email addresses, links, long numbers — is replaced, and
 * stack frames only from the platform's own source, without the machine's paths.
 *
 * **It cannot be flooded into uselessness.** Somebody who can make the platform
 * fail can choose what fails; a register that opened an issue per distinct
 * message would let them fill it, and the alert channel behind it, with noise
 * that buries the real fault. So the fingerprint ignores the message entirely,
 * at most a fixed number of new issues open per hour, and at most a fixed
 * number are open at once. Past either limit an occurrence is counted against a
 * single "capture saturated" figure the screen shows — itself a finding.
 *
 * **It changes nothing about the running platform.** It records and tells; the
 * fix is code, written and reviewed elsewhere, and deployed by a person.
 *
 * Kept on the platform's own governance record, so an issue's life — opened,
 * recurred, filed, resolved, reopened — is on the chain like any other decision.
 */

export const PLATFORM_ISSUE_PROJECT = 'platform-governance';
const PLATFORM_TENANT = 'platform';

/** How many new issues may open in one hour, before the rest are counted as saturation. */
export const NEW_ISSUES_PER_HOUR = 20;
/** How many may be open at once. */
export const MAX_OPEN_ISSUES = 200;
/** How often a recurring issue writes its count to the record. */
const RECURRENCE_WRITE_MS = 60 * 60 * 1000;
const RECENT_REFERENCES = 10;

export type PlatformIssue = {
  id: string;
  fingerprint: string;
  title: string;
  method: string;
  route: string;
  errorName: string;
  /** The message with anything that looks like data replaced. */
  message: string;
  /** The platform's own frames, outermost last: `backend/src/x.ts:123 functionName`. */
  frames: string[];
  status: 'OPEN' | 'RESOLVED';
  count: number;
  firstSeenAt: string;
  lastSeenAt: string;
  /** Correlation references of the latest occurrences, to find the full log line. */
  references: string[];
  reopened: number;
  resolved?: { by: string; at: string; note: string };
  github?: { number: number; url: string };
};

export type Occurrence = { method: string; route: string | undefined; error: unknown; correlationId: string; at?: Date };

/** Replace whatever in a message could be somebody's data. */
export function redact(message: string): string {
  return message
    .replace(/https?:\/\/\S+/gi, '<url>')
    .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '<email>')
    .replace(/(["'`‘“])(?:(?!\1).){0,400}\1/g, '<text>')
    .replace(/[0-9A-HJKMNP-TV-Z]{26}/g, '<id>')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<id>')
    .replace(/\b(?:sha256:)?[0-9a-f]{32,}\b/gi, '<hash>')
    .replace(/\d{4,}/g, '<n>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 240);
}

/** The platform's own frames from a stack, without absolute paths or anything below node_modules. */
export function ownFrames(stack: string | undefined): string[] {
  if (!stack) return [];
  const frames: string[] = [];
  for (const line of stack.split('\n').slice(1)) {
    const match = /at (?:(.+?) \()?(?:file:\/\/)?.*?((?:backend|frontend|shared)\/[^:)]+):(\d+):\d+\)?/.exec(line);
    if (!match || line.includes('node_modules')) continue;
    frames.push(`${match[2]}:${match[3]}${match[1] ? ` ${match[1].replace(/^async /, '').slice(0, 80)}` : ''}`);
    if (frames.length === 8) break;
  }
  return frames;
}

/** One fault, one fingerprint: the route, the error's kind and the functions it passed through — never the message. */
export function fingerprintOf(method: string, route: string, errorName: string, frames: readonly string[]): string {
  const path = frames.slice(0, 4).map((frame) => frame.replace(/:\d+/, ''));
  return sha256(`${method} ${route}|${errorName}|${path.join('>')}`).replace(/^sha256:/, '').slice(0, 24);
}

export class IssueRegister {
  readonly #ledger: GoldenThreadLedger;
  #issues: Map<string, PlatformIssue> | undefined;
  readonly #lastWritten = new Map<string, number>();
  #openedThisHour: { hour: number; count: number } = { hour: 0, count: 0 };
  #saturated = 0;
  #listeners: Array<(issue: PlatformIssue, how: 'OPENED' | 'REOPENED') => void> = [];

  constructor(ledger: GoldenThreadLedger) {
    this.#ledger = ledger;
  }

  #all(): Map<string, PlatformIssue> {
    if (!this.#issues) {
      this.#issues = new Map();
      for (const record of this.#ledger.entitiesOfType('PlatformIssue')) {
        const issue = record.state as unknown as PlatformIssue;
        this.#issues.set(issue.fingerprint, { ...issue });
      }
    }
    return this.#issues;
  }

  /** Told when an issue opens or reopens — the GitHub filing listens here. */
  onNew(listener: (issue: PlatformIssue, how: 'OPENED' | 'REOPENED') => void): void {
    this.#listeners.push(listener);
  }

  #write(event: { eventType: string }, issue: PlatformIssue, actor: { refType: 'System' | 'User'; refId: string }, timestamp: string): void {
    this.#ledger.commit({
      tenantId: PLATFORM_TENANT,
      projectId: PLATFORM_ISSUE_PROJECT,
      actor,
      source: actor.refType === 'User' ? 'WEB' : 'SYSTEM',
      correlationId: ulid(),
      eventType: event.eventType,
      entity: { refType: 'PlatformIssue', refId: issue.id },
      nextState: { ...issue },
      timestamp,
    });
  }

  /**
   * Record one server failure. Never throws: a failure to record a failure must
   * not turn the caller's 500 into something worse.
   */
  capture(occurrence: Occurrence): PlatformIssue | undefined {
    try {
      return this.#capture(occurrence);
    } catch {
      return undefined;
    }
  }

  #capture({ method, route, error, correlationId, at = new Date() }: Occurrence): PlatformIssue | undefined {
    const issues = this.#all();
    const errorName = error instanceof DomainError ? error.code : error instanceof Error ? error.name || 'Error' : 'NonError';
    const message = redact(error instanceof Error ? error.message : String(error));
    const frames = ownFrames(error instanceof Error ? error.stack : undefined);
    // The gateway's route id carries its method ("GET /v1/x"); the issue holds them apart.
    const routeName = route ? route.replace(/^[A-Z]+ /, '') : 'unmatched route';
    const fingerprint = fingerprintOf(method, routeName, errorName, frames);
    const now = at.toISOString();
    const existing = issues.get(fingerprint);
    if (existing) {
      const reopening = existing.status === 'RESOLVED';
      const next: PlatformIssue = {
        ...existing,
        count: existing.count + 1,
        lastSeenAt: now,
        references: [correlationId, ...existing.references].slice(0, RECENT_REFERENCES),
        ...(reopening ? { status: 'OPEN' as const, reopened: existing.reopened + 1 } : {}),
      };
      if (reopening) {
        const { resolved: _resolved, ...open } = next;
        issues.set(fingerprint, open);
        this.#write({ eventType: 'PLATFORM_ISSUE_REOPENED' }, open, { refType: 'System', refId: 'issues' }, now);
        this.#lastWritten.set(fingerprint, at.getTime());
        for (const listener of this.#listeners) listener(open, 'REOPENED');
        return open;
      }
      issues.set(fingerprint, next);
      // The count is written at most hourly, so a fault firing on every request
      // does not write an event per request; the latest count is held between.
      if (at.getTime() - (this.#lastWritten.get(fingerprint) ?? 0) >= RECURRENCE_WRITE_MS) {
        this.#write({ eventType: 'PLATFORM_ISSUE_RECURRED' }, next, { refType: 'System', refId: 'issues' }, now);
        this.#lastWritten.set(fingerprint, at.getTime());
      }
      return next;
    }
    const hour = Math.floor(at.getTime() / 3_600_000);
    if (this.#openedThisHour.hour !== hour) this.#openedThisHour = { hour, count: 0 };
    const open = [...issues.values()].filter((issue) => issue.status === 'OPEN').length;
    if (this.#openedThisHour.count >= NEW_ISSUES_PER_HOUR || open >= MAX_OPEN_ISSUES) {
      this.#saturated += 1;
      return undefined;
    }
    this.#openedThisHour.count += 1;
    const issue: PlatformIssue = {
      id: ulid(),
      fingerprint,
      title: `${errorName} in ${method} ${routeName}`.slice(0, 200),
      method,
      route: routeName,
      errorName,
      message,
      frames,
      status: 'OPEN',
      count: 1,
      firstSeenAt: now,
      lastSeenAt: now,
      references: [correlationId],
      reopened: 0,
    };
    issues.set(fingerprint, issue);
    this.#write({ eventType: 'PLATFORM_ISSUE_OPENED' }, issue, { refType: 'System', refId: 'issues' }, now);
    this.#lastWritten.set(fingerprint, at.getTime());
    for (const listener of this.#listeners) listener(issue, 'OPENED');
    return issue;
  }

  list(): PlatformIssue[] {
    return [...this.#all().values()].sort((a, b) => (a.status === b.status ? b.lastSeenAt.localeCompare(a.lastSeenAt) : a.status === 'OPEN' ? -1 : 1));
  }

  get(id: string): PlatformIssue | undefined {
    return [...this.#all().values()].find((issue) => issue.id === id);
  }

  /** Occurrences not recorded because a limit was reached since the process started. */
  saturated(): number {
    return this.#saturated;
  }

  /** An operator marks the fault fixed. It reopens by itself if it happens again. */
  resolve(id: string, input: { by: string; note: string }): PlatformIssue {
    const issue = this.get(id);
    if (!issue) throw new DomainError('ISSUE_NOT_FOUND', 'No such platform issue.', 404);
    if (issue.status === 'RESOLVED') throw new DomainError('ISSUE_RESOLVED', 'That issue is already resolved.', 409);
    const note = String(input.note ?? '').trim();
    if (note.length < 5) throw new DomainError('ISSUE_NOTE_REQUIRED', 'Say what fixed it — the change, or why it will not recur.', 422, [{ field: 'note', message: 'what fixed it' }]);
    const now = new Date().toISOString();
    const next: PlatformIssue = { ...issue, status: 'RESOLVED', resolved: { by: input.by, at: now, note: note.slice(0, 1000) } };
    this.#all().set(issue.fingerprint, next);
    this.#write({ eventType: 'PLATFORM_ISSUE_RESOLVED' }, next, { refType: 'User', refId: input.by }, now);
    return next;
  }

  /** Where the issue was filed for the people who fix code. */
  filed(id: string, github: { number: number; url: string }): PlatformIssue | undefined {
    const issue = this.get(id);
    if (!issue || issue.github?.number === github.number) return issue;
    const next: PlatformIssue = { ...issue, github };
    this.#all().set(issue.fingerprint, next);
    this.#write({ eventType: 'PLATFORM_ISSUE_FILED' }, next, { refType: 'System', refId: 'issues' }, new Date().toISOString());
    return next;
  }
}
