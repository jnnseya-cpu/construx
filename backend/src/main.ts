import { startGateway } from './api/gateway.ts';
import { startIssueFiling } from './ops/issuefiling.ts';
import { attachRevocationJournal, type RevocationRecord } from './identity/auth.ts';
import { HYGIENE_INTERVAL_MS, startHygiene, stopHygiene } from './ops/hygiene.ts';
import { rateLimiter } from './api/middleware.ts';
import { SharedLimiter } from './api/sharedlimiter.ts';
import { attachShared as attachSharedLockouts } from './identity/lockout.ts';
import { SharedLockouts } from './identity/sharedlockouts.ts';
import { assertProductionSafety, config, isPublishedSecret } from './config.ts';
import { previousSecrets } from './identity/secrets.ts';
import { Journal, RecordJournal } from './goldenthread/journal.ts';
import { readSnapshot, recordBoot, snapshotPath, startSnapshots } from './goldenthread/snapshot.ts';
import { PostgresLedgerStore, type StorePosition } from './goldenthread/pgstore.ts';
import { WriterLock } from './goldenthread/writerlock.ts';
import { Pool } from './store/postgres.ts';
import type { ACUEntry } from './billing/acu.ts';
import { startNewsletterSchedule } from './messaging/newsletter.ts';
import { setCollector, startCollectionSchedule } from './billing/collection.ts';
import { stripeCollector } from './billing/cardonfile.ts';
import { stripeConfigured } from './billing/stripe.ts';
import { coverGroupCompanies } from './group/onboarding.ts';
import { startErasureSchedule } from './identity/erasure.ts';
import { drain, outboxPosition, startOutboxDrain } from './notifications/outbox.ts';
import { drainWebhooks, startWebhookDrain, webhookOutboxPosition } from './developer/delivery.ts';
import { rehydrateKeys } from './developer/keys.ts';
import { attachKeyFile } from './identity/keyvault.ts';
import { finishErasures } from './domain/firesafety/evacuation.ts';
import { attachViewJournal, viewJournalPath } from './site/views.ts';
import { startMarketingSchedule } from './site/visibility.ts';
import { startAssurance } from './ops/assurance.ts';
import { startConsistencySweep, stopConsistencySweep } from './ops/consistencysweep.ts';
import { startTenderReminderSweep } from './ops/tenderreminders.ts';
import { startPaymentDeadlineSweep } from './ops/paymentdeadlines.ts';
import { startCommercialRiskSweep } from './ops/commercialrisk.ts';
import { startLiveCheck } from './ops/livecheck.ts';
import { startCoordinationAlertSweep } from './ops/coordinationalerts.ts';
import { startAgreementSweep } from './domain/subcoord/agreementsigning.ts';
import { startTrustedListSync } from './signing/trustedlist.ts';
import { armRepair, startRepair } from './ops/repair.ts';
import { egressConfigured, startEgress } from './ops/otlp.ts';
import { checkSelfReach, rememberSelfReach, type SelfReach } from './ops/selfreach.ts';
import { startWatch } from './ops/watch.ts';
import { startHeartbeat } from './ops/heartbeat.ts';
import { backupsEnabled, startBackupSchedule } from './ops/backup.ts';
import { Platform } from './platform.ts';

/**
 * Process entry point. One process brings up the gateway, the ledger, the AI
 * control plane and the console.
 *
 * Boot order matters and is fixed: restore the record, *then* accept traffic.
 * Listening first would serve reads against an empty ledger for as long as the
 * replay takes, and answer "no such project" for projects that exist.
 */

const platform = new Platform();

for (const warning of assertProductionSafety()) {
  process.stderr.write(`[config warning] ${warning}\n`);
}

// Two of those warnings are not warnings. A production process signing
// sessions with the published development secret is one anybody holding this
// repository can mint a session for any role on; a production process with no
// journal loses every record on its first restart. Both printed a line and
// served traffic. Neither is a state a deployment can be allowed to reach, so
// the process refuses to start rather than run in it. Nothing else here is
// refused: a missing marketing key or an undeclared TLS posture is reported on
// the operator's readiness screen, where a person decides.
if (config.env === 'production') {
  const fatal: string[] = [];
  if (isPublishedSecret(config.auth.jwtSecret)) {
    fatal.push('GATEWAY_JWT_SECRET is a published value (the development default or the example placeholder); set a deployment-specific secret, e.g. openssl rand -hex 32');
  }
  // A published value kept as the "previous" secret verifies a token anybody can
  // forge just as the current one would — the rotation would have closed nothing.
  if (previousSecrets().some((secret) => isPublishedSecret(secret))) {
    fatal.push('GATEWAY_JWT_SECRET_PREVIOUS holds a published value (the development default or the example placeholder); remove it — anything signed under it would verify');
  }
  if (config.ledger.journalPath === '') {
    fatal.push('LEDGER_JOURNAL_PATH is unset; the record would be lost on the first restart');
  }
  if (fatal.length > 0) {
    process.stderr.write(`\n[boot refused] ${fatal.join('\n[boot refused] ')}\n\nThis process will not serve a production deployment in that state. See docs/GO-LIVE.md.\n\n`);
    process.exit(1);
  }
}

// A rejection nobody caught, or an exception thrown off the request path, ends
// a Node process — and here that is a full-replay outage plus every piece of
// in-memory state. Neither was handled. Both are now logged with what is known
// and the process still exits deliberately: continuing after an unknown
// exception is how a ledger writer keeps running with corrupt state.
process.on('unhandledRejection', (reason) => {
  process.stderr.write(`[fatal] unhandled promise rejection: ${reason instanceof Error ? (reason.stack ?? reason.message) : String(reason)}\n`);
  process.exitCode = 1;
  process.kill(process.pid, 'SIGTERM');
});
process.on('uncaughtException', (error) => {
  process.stderr.write(`[fatal] uncaught exception: ${error.stack ?? error.message}\n`);
  process.exitCode = 1;
  process.kill(process.pid, 'SIGTERM');
});

// --- Durability -------------------------------------------------------------

let durability = 'in memory only — every record is lost on restart';
/** Held for as long as this process is the one extending the chain. */
let writerLock: WriterLock | undefined;

// --- The ledger store, where the deployment has a Postgres -----------------
//
// Probed before the journal is so much as read: a store that is configured and
// cannot be reached, or a database without the store's schema, refuses to start
// in the same breath as a claimed writer lock does. Booting anyway and shipping
// nothing would be a deployment that believes its record is off the box.
let ledgerStore: PostgresLedgerStore | undefined;
let pool: Pool | undefined;
if (config.ledger.postgresMode !== 'off') {
  if (config.postgres.host === '') {
    process.stderr.write(`\n[ledger-store] LEDGER_POSTGRES_MODE is "${config.ledger.postgresMode}" and POSTGRES_HOST is not set. Nothing to ship to.\n\n`);
    process.exit(1);
  }
  if (config.ledger.journalPath === '' && config.ledger.postgresMode !== 'follower') {
    process.stderr.write(
      '\n[ledger-store] LEDGER_POSTGRES_MODE needs LEDGER_JOURNAL_PATH. The journal is the write-ahead log the store ships ' +
        'from; without it a commit would be acknowledged with no durable copy anywhere until the ship completed.\n\n',
    );
    process.exit(1);
  }
  pool = new Pool(
    {
      host: config.postgres.host,
      port: config.postgres.port,
      user: config.postgres.user,
      password: config.postgres.password,
      database: config.postgres.database,
      tls: config.postgres.tls,
      verifyCertificate: config.postgres.verifyCertificate,
      applicationName: 'construx',
      searchPath: config.postgres.searchPath,
      connectTimeoutMs: config.postgres.connectTimeoutMs,
      statementTimeoutMs: config.postgres.statementTimeoutMs,
    },
    config.postgres.poolSize,
  );
  ledgerStore = new PostgresLedgerStore(pool, config.ledger.postgresMode);
  try {
    const probe = await ledgerStore.probe();
    const declared = await ledgerStore.declareEvidenceTypes();
    process.stdout.write(
      `[ledger-store] ${config.postgres.host}:${config.postgres.port}/${config.postgres.database} holds ${probe.stored} event${probe.stored === 1 ? '' : 's'} ` +
        `across ${probe.tenancies} tenanc${probe.tenancies === 1 ? 'y' : 'ies'}; ${declared} evidence-requiring type${declared === 1 ? '' : 's'} newly declared\n`,
    );
  } catch (error) {
    process.stderr.write(`\n[ledger-store] ${(error as Error).message}\n\n`);
    process.exit(1);
  }
}

/**
 * A follower's boot never ends.
 *
 * The record comes from the database and keeps coming: every poll applies what
 * the primary shipped since the last one, and the maps the platform derives
 * from the record — the identities, the API keys, the branding — are rebuilt
 * behind each batch, because they were filled once at boot and a follower's
 * boot is continuous. The journal on this host, if there is one, is neither
 * read nor written: the database is the copy a follower comes up from, and the
 * copy a promotion comes up from too.
 */
const follower = ledgerStore !== undefined && config.ledger.postgresMode === 'follower';
let following: { poll: () => Promise<number>; stop: () => void } | undefined;
if (follower && ledgerStore) {
  let stored: Awaited<ReturnType<PostgresLedgerStore['load']>>;
  try {
    stored = await ledgerStore.load();
  } catch (error) {
    process.stderr.write(`\n[ledger-store] ${(error as Error).message}\n\n`);
    process.exit(1);
  }
  const { restored, entities, discrepancies } = platform.ledger.restore(stored);
  for (const found of discrepancies) {
    process.stderr.write(
      `[ledger-store] event ${found.index} (${found.eventId}, ${found.eventType} on ${found.entity.refType} ${found.entity.refId}) ` +
        `records state hash ${found.recorded} but its patch produces ${found.computed}. The chain hash verifies. See docs/RUNBOOK.md, "State-hash discrepancies".\n`,
    );
  }
  const rebuild = (): { users: number; tenants: number } => {
    platform.exports.rehydrateBranding();
    const identity = platform.rehydrate();
    rehydrateKeys(platform.ledger);
    return identity;
  };
  const identity = rebuild();
  // Refused at the ledger, so no caller — a route, a scheduler, a repair —
  // can extend the chain from here. The gateway says the same thing earlier
  // and more usefully (503 LEDGER_FOLLOWER); this is what makes it true.
  platform.ledger.markReadOnly(
    'This process follows the record from Postgres and does not extend it. Send commands to the primary; promote this ' +
      'process by restarting it with LEDGER_POSTGRES_MODE=primary once the primary has stopped.',
  );
  platform.ledgerStore = ledgerStore;
  following = ledgerStore.follow(platform.ledger, {
    intervalMs: config.ledger.followIntervalMs,
    onApplied: () => {
      rebuild();
    },
  });
  platform.followerPoll = following.poll;
  durability =
    `FOLLOWER — ${restored} event${restored === 1 ? '' : 's'} replayed from Postgres into ${entities} entities, ` +
    `${identity.users} users across ${identity.tenants} tenancies; polling every ${config.ledger.followIntervalMs}ms; every write is ` +
    'refused (503 LEDGER_FOLLOWER); the ACU wallets are not in Postgres and read as empty here';
  if (discrepancies.length > 0) durability += ` — ${discrepancies.length} STATE-HASH DISCREPANC${discrepancies.length === 1 ? 'Y' : 'IES'} (see stderr)`;
} else if (config.ledger.journalPath !== '') {
  // Claimed before the file is read, let alone appended to.
  //
  // Two containers on one volume interleave their appends, and every event
  // after the first interleave hashes against a predecessor that is not its
  // predecessor. Nothing verifies, and nobody finds out until a replay is run
  // to prove something in a dispute. So the second process refuses to start.
  writerLock = new WriterLock(`${config.ledger.journalPath}.writer`, {
    heartbeatSeconds: config.ledger.writerHeartbeatSeconds,
  });
  /*
   * Waited for, not refused on the first try.
   *
   * Refusing immediately is correct about the danger and wrong about the
   * moment. **A redeploy is two processes on one volume by construction**: the
   * new container starts while the outgoing one is still draining, so the lock
   * is legitimately held for a few seconds every single time. The new process
   * exited, the supervisor restarted it, it exited again — and the site
   * answered **502** for as long as that went on, which is at minimum the stale
   * window and in a fast redeploy loop is indefinitely.
   *
   * So it waits out the handover before giving up. The safety property is
   * unchanged: two writers never hold it at once, and a process that cannot
   * claim it still refuses to start rather than interleaving appends. What
   * changes is that a normal restart is a pause of a few seconds instead of a
   * crash loop.
   *
   * Bounded by the stale window plus a margin, because that is the longest a
   * lock can be held by a process that has actually died — past it, either the
   * holder is alive and this process must not start, or something is wrong that
   * waiting will not fix.
   */
  const staleSeconds = config.ledger.writerHeartbeatSeconds * 3;
  const waitUntil = Date.now() + (staleSeconds + 10) * 1_000;
  let claimed = false;
  let lastError: Error | undefined;
  let announcedWait = false;
  while (!claimed) {
    try {
      const claim = writerLock.acquire();
      if (claim.taken === 'TAKEN_OVER') {
        // Said out loud. The previous holder did not release, which means it
        // was killed rather than stopped — worth knowing on the way up.
        process.stderr.write(
          `[journal] took over the writer lock from ${claim.previous?.host} (pid ${claim.previous?.pid}), ` +
            `whose last heartbeat was ${claim.previous?.heartbeatAt}. That process did not shut down cleanly.\n`,
        );
      }
      writerLock.start();
      claimed = true;
    } catch (error) {
      lastError = error as Error;
      if (Date.now() >= waitUntil) break;
      if (!announcedWait) {
        announcedWait = true;
        process.stdout.write(
          `[journal] the writer lock is held — waiting up to ${staleSeconds + 10}s for the previous process to finish ` +
            'shutting down. This is what a redeploy looks like from the new container.\n',
        );
      }
      // Busy-waiting deliberately, with a whole second between attempts: this
      // runs once, before anything is served, and a timer here would mean
      // restructuring boot around a callback for no gain.
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1_000);
    }
  }
  if (!claimed) {
    process.stderr.write(`\n[journal] ${lastError?.message ?? 'the writer lock could not be claimed'}\n\n`);
    process.exit(1);
  }

  const journal = new Journal(config.ledger.journalPath, { fsync: config.ledger.fsync });
  const { events: journalled, stats } = journal.read();

  // Which copy this process comes up from.
  //
  // With no store, or in mirror mode, the journal — as every boot has. In
  // primary mode, the database, unless this volume's journal runs past it: the
  // tail a crash left unshipped is then the longer record, and the database is
  // brought up to it. Either way the shorter copy has to be a prefix of the
  // longer, event for event; two records that share a length and differ are
  // two writers, and the boot refuses rather than picking one.
  let events = journalled;
  let restoredFrom: StorePosition['restoredFrom'] = journalled.length > 0 ? 'JOURNAL' : 'NOTHING';
  let rewriteJournal = false;
  if (ledgerStore && config.ledger.postgresMode === 'primary') {
    let stored: typeof journalled;
    try {
      stored = await ledgerStore.load();
    } catch (error) {
      process.stderr.write(`\n[ledger-store] ${(error as Error).message}\n\n`);
      process.exit(1);
    }
    const shorter = Math.min(stored.length, journalled.length);
    for (let index = 0; index < shorter; index += 1) {
      if (stored[index]!.eventId !== journalled[index]!.eventId) {
        process.stderr.write(
          `\n[ledger-store] the journal on this volume and the database diverge at event ${index + 1}: the journal holds ` +
            `${journalled[index]!.eventId} and the database ${stored[index]!.eventId}. Two processes have extended this record. ` +
            'Refusing to start rather than choosing one; see docs/RUNBOOK.md, "The journal and the store diverge".\n\n',
        );
        process.exit(1);
      }
    }
    if (stored.length >= journalled.length) {
      events = stored;
      restoredFrom = stored.length > 0 ? 'POSTGRES' : 'NOTHING';
      rewriteJournal = stored.length > journalled.length;
      if (rewriteJournal) {
        process.stdout.write(
          `[ledger-store] the database holds ${stored.length} events and this volume's journal ${journalled.length}; the journal ` +
            'is being rewritten from the database so a boot without the database can still replay.\n',
        );
      }
    } else {
      process.stdout.write(
        `[ledger-store] this volume's journal holds ${journalled.length - stored.length} event${journalled.length - stored.length === 1 ? '' : 's'} ` +
          'the database does not; they were committed and not shipped before the last stop, and will be shipped now.\n',
      );
    }
  }

  if (stats.truncated) {
    // The process died between writing the last line and finishing it. That is
    // a torn write, not corruption, and the repair drops exactly one event —
    // one that was never acknowledged to any caller, because the append had not
    // returned. Said out loud rather than fixed quietly.
    process.stderr.write(
      `[journal] the final line of ${stats.path} was incomplete and has been dropped. ` +
        'That event was never acknowledged to a caller; a torn tail is the expected result of a hard stop.\n',
    );
  }

  // Verifies every chain hash and state hash as it goes, and throws rather than
  // loading a record that has been altered. Refusing to start is the correct
  // response: a platform that boots on a broken chain is one that will be asked
  // to prove something from it later.
  //
  // From the snapshot beside the journal where one exists and agrees with it
  // — the same events, the same last id, the same chain heads — replaying only
  // what was written since. A snapshot that disagrees, is torn or cannot be
  // read is said on stderr and the whole record is replayed instead; it is a
  // shortcut, never a source of truth.
  let restored = 0;
  let entities = 0;
  let discrepancies: ReturnType<typeof platform.ledger.restore>['discrepancies'] = [];
  let snapshotNote = '';
  {
    let snapshot: ReturnType<typeof readSnapshot>;
    let refused: string | undefined;
    try {
      snapshot = readSnapshot(snapshotPath());
    } catch (error) {
      refused = (error as Error).message;
    }
    if (snapshot && refused === undefined) {
      try {
        const outcome = platform.ledger.restoreFromSnapshot(snapshot.state, events);
        restored = outcome.restored;
        entities = outcome.entities;
        discrepancies = outcome.discrepancies;
        recordBoot({ from: 'SNAPSHOT', fromSnapshot: outcome.fromSnapshot, replayed: outcome.replayed });
        snapshotNote = ` (${outcome.fromSnapshot} from the snapshot taken ${snapshot.stats.takenAt.slice(0, 16).replace('T', ' ')}, ${outcome.replayed} replayed)`;
      } catch (error) {
        refused = (error as Error).message;
      }
    }
    if (!snapshot || refused !== undefined) {
      if (refused !== undefined) {
        process.stderr.write(`[snapshot] not used: ${refused} Replaying the whole journal instead.\n`);
      }
      const outcome = platform.ledger.restore(events);
      restored = outcome.restored;
      entities = outcome.entities;
      discrepancies = outcome.discrepancies;
      recordBoot({ from: events.length > 0 ? 'JOURNAL' : 'NOTHING', fromSnapshot: 0, replayed: outcome.restored, ...(refused !== undefined ? { refused } : {}) });
    }
  }
  if (stats.truncated || rewriteJournal) journal.repair(events);
  for (const found of discrepancies) {
    // Said on the way up, every boot, until the record is examined. The chain
    // hash of this event verifies, so it is the event as written; what does
    // not agree is the state hash it recorded against its own patch, which is
    // what an earlier build produced by hashing a value JSON then changed.
    process.stderr.write(
      `[journal] event ${found.index} (${found.eventId}, ${found.eventType} on ${found.entity.refType} ${found.entity.refId}) ` +
        `records state hash ${found.recorded} but its patch produces ${found.computed}. The chain hash verifies; ` +
        'the replayed state is the one its patch produces. See docs/RUNBOOK.md, "State-hash discrepancies".\n',
    );
  }

  // ACU entries are a separate double-entry ledger by a settled decision —
  // folding them into the chain would create a second source of truth for
  // spend. Same mechanism, own file.
  const walletPath = `${config.ledger.journalPath}.acu`;
  const wallets = new RecordJournal<ACUEntry>(walletPath, { fsync: config.ledger.fsync });
  const { records, truncated: walletTorn } = wallets.read();
  if (walletTorn) {
    process.stderr.write(`[journal] the final line of ${walletPath} was incomplete and has been dropped.\n`);
  }

  const byTenant = new Map<string, ACUEntry[]>();
  for (const entry of records) {
    const list = byTenant.get(entry.tenantId) ?? [];
    list.push(entry);
    byTenant.set(entry.tenantId, list);
  }

  // Blog page views. A third file beside the chain and the wallet, for the same
  // reason the wallet is separate: a page view is not a governed act, and one
  // line per view on the hash chain would bury the record of what the company
  // did under a stream of traffic. With no journal path configured, views are
  // counted in memory and lost on restart — which the console reports rather
  // than leaving somebody to discover when the numbers reset.
  const viewPath = viewJournalPath();
  if (viewPath !== '') {
    const { truncated: viewsTorn } = attachViewJournal(viewPath, { fsync: config.ledger.fsync });
    if (viewsTorn) {
      process.stderr.write(`[journal] the final line of ${viewPath} was incomplete and has been dropped.\n`);
    }
  }

  // Revoked sessions. A fourth file beside the chain, the wallet and the
  // views, for the reason the wallet is separate: a refresh rotation revokes
  // a token every quarter of an hour per person, and one governed event per
  // rotation would bury the record of what the company did under session
  // housekeeping. Without it a restart honoured every revoked refresh token
  // again for the rest of its seven days.
  const revocationPath = `${config.ledger.journalPath}.revoked`;
  const revocations = attachRevocationJournal(new RecordJournal<RevocationRecord>(revocationPath, { fsync: config.ledger.fsync }));
  if (revocations.truncated) {
    process.stderr.write(`[journal] the final line of ${revocationPath} was incomplete and has been dropped.\n`);
  }
  if (revocations.restored > 0 || revocations.expired > 0) {
    process.stdout.write(`[identity] ${revocations.restored} revoked session(s) restored, ${revocations.expired} expired and dropped\n`);
  }

  // The identity every generated document goes out under. Held in a map and
  // committed to the chain; without this a restarted process holds a complete
  // record and cannot brand a single document from it.
  const brandings = platform.exports.rehydrateBranding();

  // The ledger holds the projects; this restores the people who can reach them.
  // Without it a replay produces a full record and nobody able to sign in.
  const identity = platform.rehydrate(byTenant);

  // And the credentials that can. Authentication happens before the platform
  // knows whose request it is, so it cannot use a tenant-scoped read — the keys
  // are indexed here, at boot, the same way the people are. Without this a
  // restart silently invalidates every integration.
  rehydrateKeys(platform.ledger);

  // Erasable keys: the keys that seal records which may have to be erased
  // (`identity/keyvault.ts`). A file of its own, rewritten whole on each
  // change, so a destroyed key is gone from it. An erasure the record holds
  // whose key survived a stop between the two writes is finished here.
  const keyFile = attachKeyFile(`${config.ledger.journalPath}.keys`, { fsync: config.ledger.fsync });
  const erasuresFinished = finishErasures(platform.ledger);
  if (erasuresFinished > 0) process.stdout.write(`[keys] ${erasuresFinished} erasure(s) finished: their keys destroyed\n`);

  journal.open();
  wallets.open();
  platform.ledger.attachJournal(journal);
  platform.attachWalletSink((entry) => wallets.append(entry));

  durability =
    `${stats.path} — ${restored} event${restored === 1 ? '' : 's'} restored${snapshotNote} into ${entities} entities, ` +
    `${identity.users} users across ${identity.tenants} tenancies, ${records.length} ACU entries, ${keyFile.keys} erasable key${keyFile.keys === 1 ? '' : 's'}, ` +
    `${brandings} branding${brandings === 1 ? '' : 's'}`;
  if (discrepancies.length > 0) durability += ` — ${discrepancies.length} STATE-HASH DISCREPANC${discrepancies.length === 1 ? 'Y' : 'IES'} (see stderr)`;
  if (!config.ledger.fsync) durability += ' (fsync OFF)';

  // Attached after the journal, so the order of durability is the order it
  // reads in: the volume first, the database behind it. Everything the journal
  // holds beyond the database's position is queued before the first new commit.
  if (ledgerStore) {
    try {
      const { queued } = ledgerStore.attach(platform.ledger, events, restoredFrom);
      platform.ledgerStore = ledgerStore;
      durability +=
        ` · Postgres ${config.ledger.postgresMode}: came up from ${restoredFrom === 'POSTGRES' ? 'the database' : restoredFrom === 'JOURNAL' ? 'the journal' : 'nothing'}` +
        (queued > 0 ? `, ${queued} event${queued === 1 ? '' : 's'} shipping now` : ', in step');
    } catch (error) {
      process.stderr.write(`\n[ledger-store] ${(error as Error).message}\n\n`);
      process.exit(1);
    }
  }
}

/**
 * The first operator, if the platform has none and one is configured.
 *
 * A deployment with no operator cannot be administered: every admin route
 * demands PLATFORM_ADMIN, the only thing that creates one is the demonstration
 * seed, and the demonstration seed is switched off in production. So the
 * platform would come up, serve the public site, and never be signable into.
 *
 * Guarded on the platform holding no operator at all rather than on the address
 * being absent, so this runs exactly once in a deployment's life. Leaving the
 * variable set afterwards is harmless — the second boot finds an operator and
 * does nothing — which matters because nobody remembers to unset it.
 */
let bootstrap = 'none configured';
const configuredOperator = config.platform.operatorEmail.trim().toLowerCase();
if (configuredOperator === '') {
  bootstrap =
    platform.operators().length > 0
      ? `${platform.operators().length} on record`
      : 'NONE — nobody can sign in. Set PLATFORM_OPERATOR_EMAIL';
} else if (platform.operators().some((o) => o.email.toLowerCase() === configuredOperator)) {
  bootstrap = `${configuredOperator} — already on record (${platform.operators().length} total)`;
} else {
  const operator = platform.createOperator({
    name: config.platform.operatorName,
    email: configuredOperator,
  });
  bootstrap = `created ${operator.email} — sign in at /app to administer the platform`;
}

// Rate-limit state, shared across replicas when a backend is configured.
// Unset means the buckets stay in this process, which is correct for one
// instance and is the multiplied-limit defect for more than one.
let limiterState = 'in-process (single instance only)';
if (config.rateLimit.redisUrl !== '') {
  rateLimiter.attachShared(new SharedLimiter({ url: config.rateLimit.redisUrl }));
  // The identity lockouts share the backend: a run spread across replicas
  // is one count going up rather than one per replica.
  attachSharedLockouts(new SharedLockouts({ url: config.rateLimit.redisUrl }));
  limiterState = `shared via ${new URL(config.rateLimit.redisUrl).host} (rate buckets and identity lockouts)`;
}

/**
 * The demonstration tenancy, when this deployment offers one.
 *
 * Primed at boot rather than on the first request. The seed carries a whole
 * lifecycle and takes seconds; doing it lazily would mean the first visitor to
 * open the sign-in page waits for it with nothing on screen, and in production
 * that visitor is the one the demonstration exists for.
 *
 * It goes through the same call the console uses, so there is one bootstrap
 * rather than two — including the part that adopts an already-seeded tenancy
 * instead of building a second one after a restart.
 *
 * The consumption figure is printed because it is real money in any mode but
 * `local`: seeding runs the AI steps of a full lifecycle against whichever
 * providers are configured. An operator switching this on in production should
 * see what it cost, not discover it on an invoice.
 */
let demonstration = 'off (set DEMO_TENANCY_ENABLED=true to seed one)';
if (config.demo.enabled && follower) {
  // A follower extends nothing, the demonstration included: it holds whatever
  // of the demonstration the primary has shipped, and the rest arrives on the
  // next poll. Seeding here was a write the ledger refused — fatal at boot for
  // a follower that started while the primary was still seeding.
  demonstration = `${platform.demonstrationUsers().length} identities as the primary has written them (a follower does not seed)`;
} else if (config.demo.enabled) {
  const before = platform.demonstrationUsers().length;
  const { getOrCreateConsoleSession } = await import('./api/routes.ts');
  const session = await getOrCreateConsoleSession(platform);
  const seeded = platform.demonstrationUsers();
  const wallet = platform.wallet(seeded[0]?.tenantId ?? '');
  demonstration =
    `${session.portfolioName} — ${seeded.length} identities, ` +
    `${before > 0 ? 'adopted from the record' : 'seeded now'}, ` +
    // The balance, not "x of y". The wallet holds the configured opening credit
    // *plus* the tier's trial grant, so reporting it against the credit alone
    // prints a number larger than its own denominator.
    `wallet ${(wallet.availableMinor() / 100).toFixed(2)} GBP available ` +
    `(opening credit ${(config.demo.acuCreditMinor / 100).toFixed(2)} plus the tier grant, less what seeding spent)`;
}

const server = await startGateway(platform, config.port);

/*
 * Whether the address in every email this process sends actually reaches it.
 *
 * Reported twice as two unrelated-looking faults: an invitation link that would
 * not open (`ERR_SSL_PROTOCOL_ERROR`), and payments guidance quoting a webhook
 * origin nothing answered. Both are `PUBLIC_BASE_URL`, and nothing had ever
 * opened it — a link is only a string until a customer clicks it, and the
 * customer is the one who finds out.
 *
 * Run once, here, rather than left to an operator pressing a button on a screen
 * they may never open. Only meaningful after the listener is up, because a
 * deployment whose proxy points at this process cannot answer before it does.
 *
 * Deliberately not fatal and deliberately not retried. It reaches out through
 * DNS, a proxy and a certificate — none of them this process's to fix, all of
 * them changeable without a restart — so the finding is printed for whoever
 * reads boot logs and cached for the operator's screen, and the process serves
 * traffic either way. A deployment behind a proxy that is still starting will
 * report unreachable here and pass when the operator checks; the screen's
 * button is what answers "is it still true".
 */
void checkSelfReach()
  .then((reach: SelfReach) => {
    rememberSelfReach(reach);
    if (reach.ok) {
      process.stdout.write(`[public address] ${reach.baseUrl} — ${reach.because}\n`);
      return;
    }
    process.stderr.write(`[public address] ${reach.state}: ${reach.because}\n`);
    if (reach.remedy) process.stderr.write(`[public address] next: ${reach.remedy}\n`);
  })
  .catch((error: unknown) => {
    // A check that throws must not be louder than the thing it checks.
    process.stderr.write(`[public address] the check itself failed: ${String(error)}\n`);
  });

// Anything a previous process queued and died before sending. This is the
// whole reason the outbox exists, and boot is when it matters: on a restored
// journal these are notices the platform decided to send and never did.
// Every timer below that writes — the outbox, the chain verifier, the sweep,
// the repair, billing, erasure, the newsletter — belongs to the primary. A
// follower that ran them would either fail on every tick against its read-only
// ledger or, worse, send a notice the primary is also sending. Read-only
// timers (the counter watch, telemetry egress) run on both.
const owed = follower ? 0 : outboxPosition(platform).due;
if (owed > 0) {
  process.stdout.write(`[outbox] ${owed} notice${owed === 1 ? '' : 's'} queued by a previous process — delivering\n`);
  void drain(platform).then((report) => {
    process.stdout.write(
      `[outbox] ${report.sent} sent, ${report.retrying} still owed, ${report.abandoned} out of attempts\n`,
    );
  });
}
const outboxTimer = follower ? (): void => undefined : startOutboxDrain(platform);

/*
 * And the integrator feed's own drain.
 *
 * Separate from the notification outbox above and deliberately so: that one
 * delivers to people through a closed catalogue of notification codes with
 * consent and branding attached, this one posts a signed body to a URL. What
 * they share is the discipline — a delivery that fails is owed rather than
 * lost, retries back off, and abandonment is recorded with its reason.
 *
 * A follower does not drain. Two processes posting the same queue is a
 * duplicate every receiver has to deduplicate, and the follower is the one
 * that must not.
 */
const webhookTimer = follower ? (): void => undefined : startWebhookDrain(platform);
const owedToIntegrators = webhookOutboxPosition(platform).due;
if (!follower && owedToIntegrators > 0) {
  process.stdout.write(
    `[webhooks] ${owedToIntegrators} deliver${owedToIntegrators === 1 ? 'y' : 'ies'} queued by a previous process — delivering\n`,
  );
  void drainWebhooks(platform).then((report) => {
    process.stdout.write(
      `[webhooks] ${report.delivered} delivered, ${report.retrying} still owed, ${report.abandoned} out of attempts\n`,
    );
  });
}

// The platform watching its own counters. Nothing read them before this; a
// counter nobody reads is one that will be wrong for a week before anybody
// notices.
const watchTimer = startWatch(platform);

// Captured platform failures, filed as GitHub issues with an issues-only token
// when one is configured. The server holds no key that can change its code.
const issueFilingTimer = startIssueFiling(platform);

// The dead-man's switch. Every watch rule runs inside this process; the one
// failure none of them can report is this process being gone. A monitor
// outside it expecting this ping is the only thing that can.
const heartbeatTimer = startHeartbeat(platform);

// The snapshot beside the journal, so the next boot replays only the tail.
// Primary only: a follower's state is the database's, and it replays from
// there.
const snapshotTimer = follower ? (): void => undefined : startSnapshots(platform.ledger);

// The record shipped off the host. A copy on the same disk survives a bad
// deploy and nothing else. Primary only: a follower's journal is a copy of a
// copy, and two processes shipping the same sets would double the store.
const backupTimer = follower
  ? (): void => undefined
  : startBackupSchedule(platform, (run) => {
      process.stdout.write(
        run.ok
          ? `[backup] set ${run.stamp} shipped: ${run.files.length} file(s), ${Math.round(run.bytes / 1_048_576)} MB in ${run.durationMs} ms${run.pruned.length > 0 ? `; pruned ${run.pruned.join(', ')}` : ''}\n`
          : `[backup] set ${run.stamp} FAILED: ${run.error}\n`,
      );
    });

// Telemetry egress. Unset means the counters still answer the admin screens and
// still die with the container, which is the state every deployment has been in
// until now — said out loud on the banner rather than left to be discovered
// after an incident nobody could reconstruct.
const egressTimer = startEgress();

// Verifying the chain before somebody has to rely on it. Without this the first
// moment a divergence could be discovered is during a dispute, by the person
// least able to do anything about it.
const assuranceTimer = follower ? undefined : startAssurance(platform);
// The sweep over every operational map that only ever grew: expired codes,
// ceremonies, enrolments, step-ups, lockouts, buckets, replies, registrations —
// and the parts of resumable uploads no device ever came back to finish, which
// is the same shape of leak on a volume rather than in a map.
startHygiene(HYGIENE_INTERVAL_MS, platform.evidence);

// The commercial chain, escalated on a timer rather than only when somebody
// opens the position: a break on a project nobody has open is otherwise found
// the next time somebody looks, which on a quiet project is never.
if (!follower) startConsistencySweep(platform);

// The tender return clock. Every recorded invitation's deadline is in the
// record and nothing read it on a timer; this tells the company's own people a
// set number of days before it closes, through the same outbox every other
// notice uses. Primary only — a follower that also sent it would double every
// reminder — and idempotent through the outbox, so a restart does not re-send.
const tenderReminderTimer = follower ? (): void => undefined : startTenderReminderSweep(platform);
const paymentDeadlineTimer = follower ? (): void => undefined : startPaymentDeadlineSweep(platform);
// Commercial risk: the weekly dashboard snapshot and the immediate escalation of a
// funding deficit or a forecast loss. Primary only, like every sweep that writes.
const commercialRiskTimer = follower ? (): void => undefined : startCommercialRiskSweep(platform);
const coordinationAlertTimer = follower ? (): void => undefined : startCoordinationAlertSweep(platform);
// The live model check: once a build, a real model reads the public held-out contracts,
// paid for by the platform's own wallet. Primary only: it writes its outcome.
const liveCheckTimer = follower ? (): void => undefined : startLiveCheck(platform);
// Subcontract agreements left unfinished — finalisation after a crash, unsent
// deliveries, lapsed signing windows, quarantined scans. Primary only.
const agreementTimer = follower ? (): void => undefined : startAgreementSweep(platform);
// Every server reads the trusted lists: whichever takes a signature checks it against them.
const trustedListTimer = startTrustedListSync(platform.qualifiedTrust);
// A seal key at a signing service: read its credential now, so the public seal pages and readiness have it.
if (platform.seal.remote) {
  void platform.seal.prepare().catch((error: unknown) => {
    process.stderr.write(`[seal] the signing service's credential could not be read: ${error instanceof Error ? error.message : String(error)}\n`);
  });
}

// Auto-repair, bounded to restart and reroute. Handed a function rather than a
// timer handle, so it can re-arm the real drain rather than clear one it could
// not replace.
if (!follower) armRepair(() => startOutboxDrain(platform));
const repairTimer = follower ? undefined : startRepair(platform);

/**
 * The subscription collection cycle.
 *
 * Off unless armed. A billing timer that starts itself on a laptop, or on a
 * staging box restored from a production journal, raises charges against real
 * tenancies — so arming it is a deliberate act on a deployment.
 */
/**
 * A group's companies are on the group's package and covered by its primary
 * company's subscription. Reconciled at boot and before every billing pass,
 * so a company created before that rule — waiting for a first month its own
 * administrators were asked to pay — opens and is covered without anybody
 * pressing anything. Said on stdout when it changes something.
 */
const coverGroups = (target: typeof platform): void => {
  const outcome = coverGroupCompanies(target);
  for (const entry of outcome.covered) process.stdout.write(`[group] ${entry.tenantId} brought under group ${entry.groupId}'s subscription\n`);
  for (const entry of outcome.refused) process.stdout.write(`[group] ${entry.tenantId} could not be brought under group ${entry.groupId}'s package: ${entry.because}\n`);
};
if (!follower) coverGroups(platform);

// The founding administrators of a company are its owners. Companies created
// before that rule — one administrator, read-only on delivery, nobody able to
// change their roles — are brought under it here. Said on stdout when it
// changes something; see `Platform.ownFoundingAdministrators`.
if (!follower) {
  for (const entry of platform.ownFoundingAdministrators()) {
    process.stdout.write(`[identity] ${entry.userId} of ${entry.tenantId} made owner: founding administrator, nobody else could have\n`);
  }
}

// The rail behind the recurring-card mandate. Where Stripe is keyed, a card
// saved at the first checkout is charged off-session each cycle; where it is
// not, the default collector still answers that no method is held.
if (!follower && stripeConfigured()) setCollector(stripeCollector(platform));

const collection = follower
  ? { stop: (): void => undefined }
  : startCollectionSchedule(
      platform,
      (report) => {
        process.stdout.write(
          `[billing] ${report.raised} charge(s) raised, ${report.settled} settled, ${report.failed} unpaid, ` +
            `${report.suspended} tenancy(ies) suspended\n`,
        );
        for (const stopped of report.suspendedTenants) {
          process.stdout.write(`[billing] suspended ${stopped.tenantId}: ${stopped.because}\n`);
        }
      },
      coverGroups,
    );

/**
 * Erasures whose grace period has run out. Always on: an erasure that was
 * requested and never carried out is a promise to a data subject the platform
 * is breaking every hour it waits.
 */
const erasures = follower
  ? { stop: (): void => undefined }
  : startErasureSchedule(platform, (report) => {
      process.stdout.write(`[privacy] ${report.erased} identit${report.erased === 1 ? 'y' : 'ies'} erased on schedule\n`);
    });

const newsletter = follower
  ? { stop: (): void => undefined }
  : startNewsletterSchedule(platform, (report) => {
      process.stdout.write(
        `[newsletter] ${report.campaign.week} issued — ${report.sent} sent, ${report.recorded} recorded, ${report.failed} failed\n`,
      );
    });

/**
 * The marketing agent's daily release. Off unless armed, like the newsletter,
 * and for the same reason; once a day by construction when it is.
 */
const marketing = follower
  ? { stop: (): void => undefined }
  : startMarketingSchedule(platform, (release) => {
      process.stdout.write(`[marketing] release ${release.day}: ${release.note}\n`);
    });

process.stdout.write(
  [
    '',
    '  CONSTRUX — Construction Operating System',
    `  Site         http://localhost:${config.port}/`,
    `  Console      http://localhost:${config.port}/app`,
    `  API routes   http://localhost:${config.port}/v1/routes`,
    `  Rate limits  ${limiterState}`,
    `  Health       http://localhost:${config.port}/readyz${config.ops.heartbeatUrl !== '' ? ` · heartbeat every ${config.ops.heartbeatIntervalSeconds}s to ${new URL(config.ops.heartbeatUrl).host}` : ' · no external monitor is told this process is alive (set OPS_HEARTBEAT_URL)'}`,
    `  Backup       ${
      follower
        ? 'not on a follower'
        : backupsEnabled()
          ? `every ${config.backup.intervalMinutes} min to ${config.objectStore.endpoint}/${config.objectStore.bucket}/${config.backup.prefix}/, keeping ${config.backup.keep} sets`
          : config.objectStore.endpoint === ''
            ? 'NONE OFF THIS HOST — the deploy script copies onto the same disk only. Set OBJECT_STORE_* to ship the record.'
            : 'off (BACKUP_INTERVAL_MINUTES=0 or no journal)'
    }`,
    `  Telemetry    ${
      egressConfigured()
        ? `shipping to ${config.otlp.endpoint} every ${config.otlp.intervalSeconds}s`
        : 'local only — counters and the security stream die with this container'
    }`,
    `  Ledger       ${durability}`,
    `  Evidence     ${
      platform.evidence.configured
        ? `${platform.evidence.backend} — up to ${Math.round(config.evidence.maxBytes / 1_048_576)}MB per object`
        : 'hashes only — no store configured, so the platform holds no files'
    }`,
    // Where the landing-page pictures are written, and whether they will still
    // be there tomorrow. Uploading one used to work, look right, and vanish on
    // the next rebuild — a silent loss with nothing anywhere saying it would
    // happen. Now the banner says it on every boot.
    `  Site media   ${
      process.env.SITE_MEDIA_PATH
        ? `${process.env.SITE_MEDIA_PATH} — survives a redeploy`
        : 'the checkout — fine on a laptop, LOST ON EVERY REDEPLOY in a container. Set SITE_MEDIA_PATH.'
    }`,
    `  Signing      ${
      config.signing.privateKeyPem === ''
        ? 'no key — every signature request will be refused'
        : 'Ed25519 key loaded; signatures are witnessed by the platform, not by the signatory'
    }`,
    `  AI mode      ${config.ai.mode}${config.ai.mode === 'local' ? ' (deterministic engines, no provider spend)' : ''}`,
    `  Operator     ${bootstrap}
  Demo         ${demonstration}
  Newsletter   ${
      config.newsletter.enabled
        ? `weekly, day ${config.newsletter.sendDayUtc} at ${config.newsletter.sendHourUtc}:00 UTC via ${config.smtp.host || 'no SMTP host — will record, not send'}`
        : 'disabled (set NEWSLETTER_ENABLED=true to arm the weekly send)'
    }
  Marketing    ${
      config.marketing.releaseEnabled
        ? // The days as well as the hour. Without them this line reads "daily
          // release at 8:00 UTC" on a deployment set to Monday, Wednesday and
          // Friday — which is the boot log disagreeing with the readiness
          // screen about the same setting, and the log is what an operator
          // reads first after a restart.
          `content release at ${config.marketing.releaseHourUtc}:00 UTC, ${
            config.marketing.releaseDaysUtc.length === 0
              ? 'every day'
              : `on UTC weekday${config.marketing.releaseDaysUtc.length === 1 ? '' : 's'} ${config.marketing.releaseDaysUtc.join(',')} (1 = Monday)`
          }`
        : 'content release disabled (set MARKETING_RELEASE_ENABLED=true to arm it; the button on SEO & Content still works)'
    }
  Billing      ${
      config.billing.collectionEnabled
        ? `hourly collection, ${config.billing.subscriptionGraceDays}-day grace, then the tenancy stops`
        : 'collection disabled (set SUBSCRIPTION_COLLECTION_ENABLED=true — it raises charges against real tenancies)'
    }`,
    '',
  ].join('\n'),
);

/**
 * Stop accepting work, then close the journal.
 *
 * Order matters here too: the server stops first so no request can be part way
 * through a commit when the file descriptor closes. Every event already
 * acknowledged is already flushed — the close is a tidy-up, not the thing that
 * makes the data durable.
 */
const shutdown = (signal: string): void => {
  // First, so the readiness probe says no and the proxy stops sending work
  // before the listener closes on requests already in flight.
  platform.beginShutdown();
  stopHygiene();
  process.stdout.write(`\nReceived ${signal}, shutting down.\n`);
  newsletter.stop();
  marketing.stop();
  collection.stop();
  erasures.stop();
  outboxTimer();
  webhookTimer();
  watchTimer();
  issueFilingTimer();
  tenderReminderTimer();
  paymentDeadlineTimer();
  commercialRiskTimer();
  liveCheckTimer();
  coordinationAlertTimer();
  agreementTimer();
  trustedListTimer();
  heartbeatTimer();
  backupTimer();
  snapshotTimer();
  stopConsistencySweep();
  /*
   * Idle keep-alive sockets do not hold the shutdown open.
   *
   * `server.close()` waits for every connection to end, and `keepAliveTimeout`
   * is 65 seconds — so a browser sitting on an idle connection could keep the
   * callback below from running, and with it the release of the writer lock,
   * long past the ten seconds a container gets before SIGKILL. The lock then
   * outlived the process that held it and the next container had to wait out
   * the stale window. Requests in flight are still finished; only idle sockets
   * are closed.
   */
  server.closeIdleConnections();
  server.close(() => {
    void (async () => {
      // Whatever is still queued for Postgres gets a bounded chance to land.
      // Not a condition of a clean stop: every one of those events is in the
      // journal, and the next boot ships them. Said out loud where any remain.
      following?.stop();
      if (ledgerStore) {
        const pending = follower ? 0 : await ledgerStore.flush(5_000);
        ledgerStore.close();
        if (pending > 0) {
          process.stderr.write(`[ledger-store] stopping with ${pending} event${pending === 1 ? '' : 's'} not yet in Postgres; they are in the journal and ship on the next boot.\n`);
        }
        await pool?.close().catch(() => undefined);
      }
      platform.ledger.journal?.close();
      // Released last, after the descriptor is closed. Releasing first would
      // leave a window in which another process could claim the volume while
      // this one still had the journal open.
      writerLock?.release();
      process.exit(0);
    })();
  });
};

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
