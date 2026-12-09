import { EMPTY_STATE_HASH } from '../core/canonical.ts';
import { DomainError } from '../core/errors.ts';
import { EVENT_TYPES } from './eventTypes.ts';
import type { GoldenThreadLedger } from './ledger.ts';
import type { GoldenThreadEvent } from './types.ts';

/**
 * The Golden Thread in Postgres: the ledger's durable store off the box.
 *
 * `deploy/postgres/schema.sql` has carried the design and `store/postgres.ts`
 * the client; this is the piece between them and the ledger. It does not make
 * the ledger asynchronous. `commit()` is synchronous and called from several
 * hundred places, and the in-memory record is what every read answers from;
 * rewriting that to await a round trip on every write would be a rewrite of the
 * domain layer to buy latency. Instead:
 *
 * - **The journal stays the write-ahead log.** A commit is durable on the
 *   volume before it is acknowledged, exactly as today.
 * - **Every committed event is shipped here, in commit order, one transaction
 *   each.** The database's own trigger refuses any event that does not follow
 *   the head of its project's chain, so the record here is the same chain and
 *   cannot silently fork. Shipping runs behind the commit; a database that is
 *   down does not stop the platform, it grows the queue, and the queue is
 *   reported.
 * - **A process comes up from here.** In `primary` mode boot replays the
 *   database, verifying every hash exactly as a journal replay does, then ships
 *   whatever its own journal holds beyond the database's position — the tail a
 *   crash left unshipped. A new host with an empty volume comes up with the
 *   whole record. In `mirror` mode boot still replays the journal and the
 *   database is brought up to date beside it, which is how a deployment
 *   proves the two agree before it trusts the second.
 *
 * **What this does and does not change.** Recovery no longer depends on the
 * backup interval of one file: the record is off the box within the ship lag,
 * which is reported. Failover is a boot on another host — or, in `follower`
 * mode, a host that is already up: a follower replays the database at boot,
 * polls it for what the primary ships afterwards and applies each batch to its
 * own in-memory record, answers every read, and refuses every write with the
 * primary's address in the refusal. Promotion is a restart in primary mode
 * once the primary has stopped, which takes the time a boot takes and not the
 * time a replay takes, because the record is already loaded and the database
 * is the copy it loads from. What none of this changes is the writer: there
 * is still one process extending the chain at a time, because two processes
 * would each hold a different in-memory record. The writer lock is therefore
 * still load-bearing, and the chain trigger is the database catching the case
 * where it failed — a refused event halts shipping and says so, rather than
 * being retried into a fork.
 *
 * **Ordering.** Events are stored with the platform's commit ordinal
 * (`sequence`) and replayed in that order. The ledger's read order is
 * `(timestamp, eventId)`, and an offline capture carries the device's own
 * timestamp, which can precede the event it chains from; replaying in read order
 * would break the chain on exactly those records.
 *
 * **The body is the record.** The event is stored as the JSON line the journal
 * writes, and replay parses that. The columns beside it are for querying. A
 * replay that reassembled the event from columns would be a second
 * serialisation that has to agree byte for byte with the first for ever, and
 * the chain hash is over those bytes.
 */

export type LedgerStoreMode = 'off' | 'mirror' | 'primary' | 'follower';

type Row = Record<string, unknown>;
type Result<R = Row> = { rows: R[]; rowCount: number };

/** One connection, inside a transaction the client has already scoped to a tenancy. */
export interface StoreConnection {
  query<R = Row>(sql: string, params?: unknown[]): Promise<Result<R>>;
}

/**
 * The slice of `store/postgres.ts`'s `Pool` this store uses. Narrow so the
 * store's ordering, retry and halt behaviour can be tested against a stand-in
 * that enforces the schema's rules without a server.
 */
export interface StoreClient {
  query<R = Row>(sql: string, params?: unknown[]): Promise<Result<R>>;
  asTenant<T>(tenantId: string, work: (connection: StoreConnection) => Promise<T>): Promise<T>;
}

export type StorePosition = {
  mode: LedgerStoreMode;
  /** The highest commit ordinal the database holds. */
  stored: number;
  /** Committed here and not yet in the database. Zero when the two agree. */
  pending: number;
  shippedThisProcess: number;
  lastShippedAt?: string;
  /** The last failure to ship, kept until a ship succeeds. Retried. */
  lastError?: string;
  /** Shipping stopped for a reason retrying cannot fix. Nothing is dropped. */
  halted?: string;
  /** Where this process's record came from at boot. */
  restoredFrom?: 'POSTGRES' | 'JOURNAL' | 'NOTHING';
  /** In follower mode: how the poll is going and how far behind the database this process is. */
  following?: {
    intervalMs: number;
    /** Events this process holds, all of them from the database. */
    applied: number;
    /** Events the database holds that this process has not yet applied. */
    behind: number;
    lastPolledAt?: string;
    lastAppliedAt?: string;
    /** The last poll that failed, kept until one succeeds. */
    lastError?: string;
  };
};

const INSERT_EVENT = `
  INSERT INTO event (
    event_id, tenant_id, project_id, occurred_at, device_timestamp,
    actor_type, actor_id, actor_roles, source,
    event_type, entity_type, entity_id, action,
    before_hash, after_hash, diff, evidence_refs, ai, policy,
    correlation_id, causation_id, chain_hash, previous_chain_hash,
    sequence, body
  ) VALUES (
    $1, $2, $3, $4, $5,
    $6, $7, $8, $9,
    $10, $11, $12, $13,
    $14, $15, $16, $17, $18, $19,
    $20, $21, $22, $23,
    $24, $25
  )`;

/** The event as a row. `previousChainHash` of the empty hash is the schema's NULL: the first event of a project. */
function rowOf(event: GoldenThreadEvent, sequence: number): unknown[] {
  return [
    event.eventId,
    event.tenantId,
    event.projectId,
    event.timestamp,
    event.deviceTimestamp ?? null,
    event.actor.refType,
    event.actor.refId,
    event.roleAtAction ?? [],
    event.source,
    event.eventType,
    event.entity.refType,
    event.entity.refId,
    event.action,
    event.beforeHash,
    event.afterHash,
    // The jsonb columns, as JSON text. The client renders a JavaScript array as
    // a Postgres array literal — right for `actor_roles`, which is `text[]`,
    // and wrong for a patch, which is a JSON document that happens to be a
    // list. Found on the first live boot: every event was refused with
    // `invalid input syntax for type json` and retried for ever.
    JSON.stringify(event.diff),
    JSON.stringify(event.evidenceRefs ?? []),
    event.ai === undefined ? null : JSON.stringify(event.ai),
    event.policy === undefined ? null : JSON.stringify(event.policy),
    event.correlationId,
    event.causationId ?? null,
    event.chainHash,
    event.previousChainHash === undefined || event.previousChainHash === EMPTY_STATE_HASH ? null : event.previousChainHash,
    sequence,
    JSON.stringify(event),
  ];
}

/** SQLSTATE classes the database raises for a fact about the record rather than about the connection. */
function unretryable(error: unknown): string | undefined {
  const state = (error as { sqlState?: string }).sqlState;
  if (!state) return undefined;
  // 22xxx data (a value the column will not take), 23xxx integrity (the chain
  // trigger, the unique chain index, the evidence trigger), 42501 insufficient
  // privilege (the tenant trigger), 42xxx syntax or undefined table (the schema
  // is not applied). None of these changes on a retry; retrying would be
  // hammering the same refusal.
  if (state.startsWith('22') || state.startsWith('23') || state.startsWith('42')) return state;
  return undefined;
}

export class PostgresLedgerStore {
  readonly #client: StoreClient;
  readonly #mode: LedgerStoreMode;
  readonly #log: (line: string) => void;
  readonly #retryMs: number;
  readonly #maxRetryMs: number;
  readonly #queue: Array<{ sequence: number; event: GoldenThreadEvent }> = [];
  #stored = 0;
  #sequence = 0;
  #shipped = 0;
  /**
   * The lease that says this process may extend the chain, where one is in use.
   *
   * Optional: a deployment with no lease behaves exactly as it always has — the
   * file writer lock and the chain trigger. With one, the ship path asks it
   * before every batch, so a process that lost the lease during a pause stops
   * at the queue instead of at the database.
   */
  #lease: { assertHeld: () => number } | undefined;
  #lastShippedAt: string | undefined;
  #lastError: string | undefined;
  #halted: string | undefined;
  #restoredFrom: StorePosition['restoredFrom'];
  #following: { intervalMs: number; applied: number; lastPolledAt?: string; lastAppliedAt?: string; lastError?: string } | undefined;
  #draining = false;
  #retryDelay: number;
  #timer: NodeJS.Timeout | undefined;
  #idle: Array<() => void> = [];
  #closed = false;

  constructor(
    client: StoreClient,
    mode: Exclude<LedgerStoreMode, 'off'>,
    options: { retryMs?: number; maxRetryMs?: number; log?: (line: string) => void } = {},
  ) {
    this.#client = client;
    this.#mode = mode;
    this.#retryMs = options.retryMs ?? 1_000;
    this.#maxRetryMs = options.maxRetryMs ?? 30_000;
    this.#retryDelay = this.#retryMs;
    this.#log = options.log ?? ((line) => process.stderr.write(`${line}\n`));
  }

  get mode(): LedgerStoreMode {
    return this.#mode;
  }

  /**
   * Whether the schema is applied and where the record stands. Refuses, by
   * name, a database that has the client's tables but not the store's columns.
   */
  async probe(): Promise<{ stored: number; tenancies: number }> {
    let position: Result<{ sequence: unknown }>;
    let tenancies: Result<{ count: unknown }>;
    try {
      position = await this.#client.query<{ sequence: unknown }>('SELECT sequence FROM ledger_position WHERE id = 1');
      tenancies = await this.#client.query<{ count: unknown }>('SELECT count(*)::int AS count FROM tenancy');
      await this.#client.query('SELECT sequence, body FROM event WHERE false');
    } catch (error) {
      const state = (error as { sqlState?: string }).sqlState;
      if (state === '42P01' || state === '42703') {
        throw new DomainError(
          'LEDGER_STORE_SCHEMA_MISSING',
          `The database at hand does not carry the ledger store's schema (${(error as Error).message}). Apply ` +
            'deploy/postgres/schema.sql — it is idempotent, and adds the store’s columns and tables to a database that ' +
            'already holds the log.',
          503,
        );
      }
      throw error;
    }
    this.#stored = Number(position.rows[0]?.sequence ?? 0);
    return { stored: this.#stored, tenancies: Number(tenancies.rows[0]?.count ?? 0) };
  }

  /**
   * Tell the database which event types require evidence, from the catalogue.
   * The trigger enforcing it reads this table; without the list it enforces
   * nothing, and the list belongs to the platform.
   */
  async declareEvidenceTypes(): Promise<number> {
    const types = EVENT_TYPES.filter((definition) => definition.requiresEvidence).map((definition) => definition.code);
    let declared = 0;
    for (const code of types) {
      const result = await this.#client.query('INSERT INTO event_type_requiring_evidence (event_type) VALUES ($1) ON CONFLICT DO NOTHING', [code]);
      declared += result.rowCount;
    }
    return declared;
  }

  /**
   * Every event the database holds, in commit order, ready for `ledger.restore`.
   *
   * Read one tenancy at a time, because row-level security shows a connection
   * one tenancy; merged by sequence, and refused where the sequence has a gap —
   * a row written without a body (by hand, or by a build before this store)
   * cannot be replayed, and skipping it would leave a chain that verifies
   * against nothing.
   *
   * **Bounded by the position read first.** The tenancies are read in separate
   * transactions, and a primary may be committing while they are: read
   * unbounded, tenancy A could be read before event 701 and tenancy B after
   * 702, which looks exactly like a gap, and the position read earlier would
   * disagree with a count read later. The primary ships one event per
   * transaction, in order, with the position in the same transaction — so once
   * the position says P, every event up to P is committed, and reading each
   * tenancy up to P reads one consistent record. Anything beyond P is the
   * next poll's.
   */
  async load(): Promise<GoldenThreadEvent[]> {
    const position = await this.#client.query<{ sequence: unknown }>('SELECT sequence FROM ledger_position WHERE id = 1');
    const upTo = Number(position.rows[0]?.sequence ?? 0);
    const tenancies = await this.#client.query<{ tenant_id: string }>('SELECT tenant_id FROM tenancy ORDER BY first_sequence');
    const loaded: Array<{ sequence: number; event: GoldenThreadEvent }> = [];
    for (const { tenant_id } of tenancies.rows) {
      const rows = await this.#client.asTenant(tenant_id, (connection) =>
        connection.query<{ sequence: unknown; body: string | null }>('SELECT sequence, body FROM event WHERE sequence IS NOT NULL AND sequence <= $1 ORDER BY sequence', [upTo]),
      );
      for (const row of rows.rows) {
        if (row.body === null) {
          throw new DomainError(
            'LEDGER_STORE_UNREPLAYABLE',
            `Event at sequence ${String(row.sequence)} in tenancy ${tenant_id} has no body and cannot be replayed. It was written ` +
              'by something other than this store.',
          );
        }
        loaded.push({ sequence: Number(row.sequence), event: JSON.parse(row.body) as GoldenThreadEvent });
      }
    }
    loaded.sort((a, b) => a.sequence - b.sequence);
    for (const [index, entry] of loaded.entries()) {
      if (entry.sequence !== index + 1) {
        throw new DomainError(
          'LEDGER_STORE_GAP',
          `The database holds event ${entry.sequence} where ${index + 1} was expected. A gap in the record cannot be replayed; ` +
            'restore refused rather than loaded around it.',
        );
      }
    }
    if (loaded.length !== upTo) {
      throw new DomainError(
        'LEDGER_STORE_POSITION_DISAGREES',
        `ledger_position says ${upTo} events are stored and ${loaded.length} were read. The record and its position ` +
          'were written in the same transaction, so this is a database somebody has edited.',
      );
    }
    this.#stored = upTo;
    this.#restoredFrom = loaded.length > 0 ? 'POSTGRES' : 'NOTHING';
    return loaded.map((entry) => entry.event);
  }

  /**
   * Every event beyond `sequence`, in commit order: what a follower applies
   * on each poll. Refused where the run is not contiguous from `sequence + 1`,
   * for the reason `load` refuses a gap — a chain applied around a missing
   * event verifies against nothing. Bounded by `upTo`, the position the poll
   * read first, for the reason `load` is: tenancies read one after another
   * while the primary commits would otherwise show a gap that is not there,
   * and a follower halts for good on a gap.
   */
  async loadAfter(sequence: number, upTo: number): Promise<GoldenThreadEvent[]> {
    const tenancies = await this.#client.query<{ tenant_id: string }>('SELECT tenant_id FROM tenancy ORDER BY first_sequence');
    const loaded: Array<{ sequence: number; event: GoldenThreadEvent }> = [];
    for (const { tenant_id } of tenancies.rows) {
      const rows = await this.#client.asTenant(tenant_id, (connection) =>
        connection.query<{ sequence: unknown; body: string | null }>('SELECT sequence, body FROM event WHERE sequence > $1 AND sequence <= $2 ORDER BY sequence', [
          sequence,
          upTo,
        ]),
      );
      for (const row of rows.rows) {
        if (row.body === null) {
          throw new DomainError(
            'LEDGER_STORE_UNREPLAYABLE',
            `Event at sequence ${String(row.sequence)} in tenancy ${tenant_id} has no body and cannot be applied. It was written ` +
              'by something other than this store.',
          );
        }
        loaded.push({ sequence: Number(row.sequence), event: JSON.parse(row.body) as GoldenThreadEvent });
      }
    }
    loaded.sort((a, b) => a.sequence - b.sequence);
    for (const [index, entry] of loaded.entries()) {
      if (entry.sequence !== sequence + index + 1) {
        throw new DomainError(
          'LEDGER_STORE_GAP',
          `The database holds event ${entry.sequence} where ${sequence + index + 1} was expected. A gap in the record cannot be applied; ` +
            'the follower refused rather than applied around it.',
        );
      }
    }
    return loaded.map((entry) => entry.event);
  }

  /**
   * Keep a ledger in step with the database: the follower's loop.
   *
   * Each poll reads the database's position; where it is ahead of what this
   * process holds, the events beyond are loaded and applied through
   * `ledger.restore`, which verifies every hash exactly as a boot does. A poll
   * that fails on the connection is recorded and tried again on the next tick.
   * A batch that does not chain from what this process holds halts the follower
   * for good: the database and this process disagree about the record, and
   * applying around that would be a second record wearing the first's name.
   *
   * `onApplied` is where the process rebuilds whatever it derives from the
   * record — the identities, the API keys, the branding — because those maps
   * are filled at boot from the ledger and a follower's boot never ends.
   */
  follow(
    ledger: GoldenThreadLedger,
    options: { intervalMs: number; onApplied?: (events: GoldenThreadEvent[]) => void },
  ): { poll: () => Promise<number>; stop: () => void } {
    if (this.#mode !== 'follower') {
      throw new DomainError('LEDGER_STORE_NOT_FOLLOWER', `The store is in ${this.#mode} mode; only a follower polls the database.`);
    }
    const state: { intervalMs: number; applied: number; polling: boolean; lastPolledAt?: string; lastAppliedAt?: string; lastError?: string } = {
      intervalMs: options.intervalMs,
      applied: ledger.size,
      polling: false,
    };
    this.#following = state;
    let timer: NodeJS.Timeout | undefined;
    const stop = (): void => {
      if (timer) clearInterval(timer);
      timer = undefined;
    };
    const poll = async (): Promise<number> => {
      if (state.polling || this.#closed || this.#halted) return 0;
      state.polling = true;
      try {
        const position = await this.#client.query<{ sequence: unknown }>('SELECT sequence FROM ledger_position WHERE id = 1');
        const stored = Number(position.rows[0]?.sequence ?? 0);
        this.#stored = stored;
        state.lastPolledAt = new Date().toISOString();
        if (stored <= state.applied) {
          state.lastError = undefined;
          return 0;
        }
        const events = await this.loadAfter(state.applied, stored);
        if (events.length === 0) return 0;
        ledger.restore(events);
        state.applied += events.length;
        state.lastAppliedAt = new Date().toISOString();
        state.lastError = undefined;
        options.onApplied?.(events);
        return events.length;
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (code === 'JOURNAL_CHAIN_BROKEN' || code === 'LEDGER_STORE_GAP' || code === 'LEDGER_STORE_UNREPLAYABLE') {
          this.#halted =
            `the database's record no longer follows this process's: ${(error as Error).message} Following has stopped at ${state.applied} ` +
            'events; this process answers reads from what it holds and applies nothing further. Restart it to replay the database afresh. ' +
            'See docs/RUNBOOK.md, "A follower halted".';
          this.#log(`[ledger-store] ${this.#halted}`);
          stop();
          return 0;
        }
        if (!state.lastError?.endsWith((error as Error).message)) {
          this.#log(`[ledger-store] the follower could not poll the database and will try again: ${(error as Error).message}`);
        }
        state.lastError = `${new Date().toISOString()} ${(error as Error).message}`;
        return 0;
      } finally {
        state.polling = false;
      }
    };
    timer = setInterval(() => void poll(), options.intervalMs);
    // Never hold the process open on account of the poll.
    timer.unref();
    return { poll, stop };
  }

  /**
   * Bind the writer lease this store ships under.
   *
   * Separate from the constructor because the lease is taken at boot, after the
   * store exists and before anything is shipped, and because a follower has no
   * lease until the moment it is promoted.
   */
  useLease(lease: { assertHeld: () => number } | undefined): void {
    this.#lease = lease;
  }

  /**
   * Follow a ledger. `history` is what the ledger holds now, in commit order —
   * the journal's contents — and everything beyond the database's position is
   * queued first, so a crash between a commit and its ship loses nothing.
   */
  attach(ledger: GoldenThreadLedger, history: readonly GoldenThreadEvent[], restoredFrom?: StorePosition['restoredFrom']): { queued: number } {
    if (this.#mode === 'follower') {
      throw new DomainError(
        'LEDGER_STORE_FOLLOWER',
        'A follower reads the database and never ships to it. Two processes shipping to one record is the fork the chain trigger exists to refuse.',
      );
    }
    if (restoredFrom) this.#restoredFrom = restoredFrom;
    if (history.length < this.#stored) {
      throw new DomainError(
        'LEDGER_STORE_AHEAD',
        `The database holds ${this.#stored} events and this process holds ${history.length}. A process cannot follow a record ` +
          'longer than its own — in primary mode it replays the database first; in mirror mode the journal is behind the ' +
          'database, which means another process has been shipping to it.',
      );
    }
    let queued = 0;
    for (let index = this.#stored; index < history.length; index += 1) {
      this.#queue.push({ sequence: index + 1, event: history[index]! });
      queued += 1;
    }
    this.#sequence = history.length;
    ledger.subscribe((event) => {
      this.#sequence += 1;
      this.#queue.push({ sequence: this.#sequence, event });
      this.#kick();
    });
    this.#kick();
    return { queued };
  }

  /** Wait until the queue is empty, or the time is up. Returns what is still pending. */
  async flush(timeoutMs: number): Promise<number> {
    if (this.#queue.length === 0 || this.#halted) return this.#queue.length;
    this.#kick();
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, timeoutMs);
      this.#idle.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
    return this.#queue.length;
  }

  /** Stop shipping. Anything pending stays in the journal for the next boot. */
  close(): void {
    this.#closed = true;
    if (this.#timer) clearTimeout(this.#timer);
  }

  position(): StorePosition {
    return {
      mode: this.#mode,
      stored: this.#stored,
      pending: this.#queue.length,
      shippedThisProcess: this.#shipped,
      ...(this.#lastShippedAt ? { lastShippedAt: this.#lastShippedAt } : {}),
      ...(this.#lastError ? { lastError: this.#lastError } : {}),
      ...(this.#halted ? { halted: this.#halted } : {}),
      ...(this.#restoredFrom ? { restoredFrom: this.#restoredFrom } : {}),
      ...(this.#following
        ? {
            following: {
              intervalMs: this.#following.intervalMs,
              applied: this.#following.applied,
              behind: Math.max(0, this.#stored - this.#following.applied),
              ...(this.#following.lastPolledAt ? { lastPolledAt: this.#following.lastPolledAt } : {}),
              ...(this.#following.lastAppliedAt ? { lastAppliedAt: this.#following.lastAppliedAt } : {}),
              ...(this.#following.lastError ? { lastError: this.#following.lastError } : {}),
            },
          }
        : {}),
    };
  }

  /**
   * The database's chain heads against the ledger's, project by project. The
   * check a deployment in mirror mode runs before it switches to primary, and
   * the one an operator runs when the two counts disagree.
   */
  async compareHeads(ledger: GoldenThreadLedger): Promise<{ projects: number; agreeing: number; differing: string[]; missing: string[] }> {
    const tenancies = await this.#client.query<{ tenant_id: string }>('SELECT tenant_id FROM tenancy');
    const stored = new Map<string, string>();
    for (const { tenant_id } of tenancies.rows) {
      const heads = await this.#client.asTenant(tenant_id, (connection) =>
        connection.query<{ project_id: string; chain_hash: string }>('SELECT project_id, chain_hash FROM chain_head'),
      );
      for (const head of heads.rows) stored.set(head.project_id, head.chain_hash);
    }
    const projects = new Set(ledger.events().map((event) => event.projectId));
    const differing: string[] = [];
    const missing: string[] = [];
    for (const projectId of projects) {
      const here = ledger.chainHead(projectId);
      const there = stored.get(projectId);
      if (there === undefined) missing.push(projectId);
      else if (there !== here) differing.push(projectId);
    }
    return { projects: projects.size, agreeing: projects.size - differing.length - missing.length, differing, missing };
  }

  // ------------------------------------------------------------ shipping

  #kick(): void {
    if (this.#draining || this.#closed || this.#halted || this.#queue.length === 0) return;
    if (this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = undefined;
    }
    this.#draining = true;
    void this.#drain();
  }

  async #drain(): Promise<void> {
    try {
      while (this.#queue.length > 0 && !this.#closed && !this.#halted) {
        const head = this.#queue[0]!;
        try {
          // Before the batch, not after. A process whose lease lapsed during a
          // pause must find out at its own queue rather than at the database —
          // by then it has already sent the statement, and "the trigger refused
          // it" is a worse sentence than "this process no longer holds the
          // lease" for the person reading the log at 3am.
          this.#lease?.assertHeld();
          await this.#ship(head.sequence, head.event);
        } catch (error) {
          const state = unretryable(error);
          if (state) {
            // The database refused the event on a fact about the record: it
            // does not follow the head it holds, or it belongs to a tenancy
            // this connection is not acting for. Retrying cannot change that,
            // and shipping past it would put later events on a fork. Stop, keep
            // everything, say so.
            this.#halted =
              `event ${head.event.eventId} (sequence ${head.sequence}, ${head.event.eventType} on ${head.event.projectId}) was refused by the ` +
              `database with SQLSTATE ${state}: ${(error as Error).message}. Shipping has stopped with ${this.#queue.length} event(s) ` +
              'held in the journal. Another process has extended this chain, or the database has been edited. See docs/RUNBOOK.md, ' +
              '"The ledger store halted".';
            this.#log(`[ledger-store] ${this.#halted}`);
            return;
          }
          // Said once per distinct failure rather than once per retry, so a
          // database that is down for an hour is one line and not thousands —
          // and a database that is down at all is at least one line.
          if (!this.#lastError?.endsWith((error as Error).message)) {
            this.#log(`[ledger-store] shipping failed and will be retried: ${(error as Error).message} (${this.#queue.length} pending)`);
          }
          this.#lastError = `${new Date().toISOString()} ${(error as Error).message}`;
          this.#timer = setTimeout(() => {
            this.#timer = undefined;
            this.#kick();
          }, this.#retryDelay);
          this.#retryDelay = Math.min(this.#maxRetryMs, this.#retryDelay * 2);
          return;
        }
        this.#queue.shift();
        this.#stored = head.sequence;
        this.#shipped += 1;
        this.#lastShippedAt = new Date().toISOString();
        this.#lastError = undefined;
        this.#retryDelay = this.#retryMs;
      }
    } finally {
      this.#draining = false;
      if (this.#queue.length === 0 || this.#halted) {
        const waiting = this.#idle.splice(0, this.#idle.length);
        for (const resolve of waiting) resolve();
      }
    }
  }

  /**
   * One event, one transaction, as its tenancy. Idempotent: a crash between the
   * insert committing and the process noting it re-ships the same event, and
   * the database already holding it is the success case, not a chain break.
   */
  async #ship(sequence: number, event: GoldenThreadEvent): Promise<void> {
    await this.#client.asTenant(event.tenantId, async (connection) => {
      const present = await connection.query<{ event_id: string }>('SELECT event_id FROM event WHERE event_id = $1', [event.eventId]);
      if (present.rows.length === 0) {
        await connection.query('INSERT INTO tenancy (tenant_id, first_sequence) VALUES ($1, $2) ON CONFLICT (tenant_id) DO NOTHING', [
          event.tenantId,
          sequence,
        ]);
        await connection.query(INSERT_EVENT, rowOf(event, sequence));
      }
      await connection.query(
        'INSERT INTO ledger_position (id, sequence) VALUES (1, $1) ON CONFLICT (id) DO UPDATE SET sequence = EXCLUDED.sequence, updated_at = now() WHERE ledger_position.sequence < EXCLUDED.sequence',
        [sequence],
      );
    });
  }
}
