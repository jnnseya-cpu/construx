# Runbook

How this system is built, released, operated and recovered. `docs/STATE.md`
says what exists; this says how to run it.

**First deploy?** `docs/GOING-LIVE.md` is the one-time path: choosing a host,
pointing a domain, TLS, and the first account. This document is everything
after that.

---

## Where things go

Three deployables in one repository, and one of them does not deploy anywhere
on its own.

| | What it is | Where it runs |
|---|---|---|
| `backend/` | The service — API, engines, ledger, AI control plane | One Node process in a container |
| `frontend/` | The browser application, plain ES modules | Served by the backend from the same origin |
| `shared/` | The canonical vocabulary | Imported by the backend, served to the browser |

**The frontend is served by the backend.** One origin, one certificate, one
deploy, no CORS, no API-origin configuration. That is a deployment decision, not
an architectural one: it lives in a single constant in
`backend/src/api/gateway.ts`, and moving the frontend to a CDN later changes
that constant and a DNS record rather than any code.

**Target: one container on a managed platform, with a persistent volume.**
Fly.io, Render and Railway all fit. One process, one port, one volume.

```
                    ┌──────────────────────────────┐
   TLS terminated   │  container                   │
   by the platform  │                              │
   ───────────────► │  node backend/src/main.ts    │
        :443        │    ├── / and /about …        │  server-rendered site
                    │    ├── /app                  │  console shell
                    │    ├── /v1/*                 │  API
                    │    └── static from frontend/ │
                    │                              │
                    │  /data  ◄── persistent volume│
                    │    ledger.jsonl              │  the record
                    │    ledger.jsonl.acu          │  ACU entries
                    └──────────────────────────────┘
```

---

## Processes

### Build

There is none. Node 22 strips the types at load, the frontend is plain ES
modules, and nothing is compiled or bundled. `npm ci --omit=dev` runs in the
image only to prove the production dependency set stays empty — if something
ever acquires a runtime dependency, the image gets it rather than failing at
3am.

```bash
docker build -f deploy/Dockerfile -t construx:$(git rev-parse --short HEAD) .
```

### Release

1. CI must be green: typecheck, the full suite, an image build, and a container
   boot that checks `/readyz` **and** that `/v1/console/session` answers 403.
2. Deploy the image. The platform starts the new container, waits for
   `/readyz`, then drains the old one.
3. Watch the first boot line. It states what was restored:
   `Ledger  /data/ledger.jsonl — 12,481 events restored into 3,902 entities,
   47 users across 6 tenancies, 918 ACU entries`.

**Readiness, not liveness, gates traffic.** `/healthz` answers as soon as the
process is up; `/readyz` answers when the platform is actually able to serve.

`/readyz` also carries the **commit the running container was built from**, so
"is the live site on the latest?" is a question anybody can answer from a
browser:

```
curl -sS https://construxvg.com/readyz | grep -o '"commit":"[^"]*"'
```

Compare it against `git rev-parse origin/claude/ai-agent-construction-os-999410`.

- **They match** — the deploy has run and the site is current.
- **They differ** — the deployer has not picked the push up. Check
  `systemctl status construx-deploy.timer` and
  `journalctl -u construx-deploy -n 50` on the host.
- **`unknown`** — the container was started by hand rather than by
  `autodeploy.sh`, which is the only thing that sets `BUILD_COMMIT`. It is
  serving, but nothing knows what it is serving.

This exists because of a real failure recorded in `docs/STATE.md`: every commit
passed CI, none of it was running, and the box sat eleven commits behind for a
day. Nothing noticed, because CI answers "does this build" and nothing was
answering "is this running".
Between them sits the journal replay, and a container marked ready during a
replay answers "no such project" for projects that exist.

### Automatic deploy

A push to the tracked branch goes live within a minute, without anybody logging
in. `deploy/autodeploy.sh` runs on the host from a systemd timer:

```
fetch → nothing new? exit quietly
      → back up the journal
      → fast-forward, build, up
      → wait for /readyz
      → ready? done.   not ready? put the previous commit back and rebuild.
```

**What runs as root is not what was pushed.** The timer runs a root-owned copy
of the script at `/usr/local/lib/construx/autodeploy.sh`, installed by
`deploy/provision.sh` (and, on a host provisioned before this, by the first run
of the checkout's script, which then points the unit at the copy). A push
changes what is deployed, never the script deploying it; when the checkout
carries a newer script, every deploy logs *run deploy/provision.sh to adopt it*.
Before anything is checked out, the commit's `deploy/compose*.yaml` are refused
if they ask for a privileged container, the host's namespaces, devices,
capabilities, the Docker socket or a path outside `deploy/`. To deploy only
signed commits, give the unit `Environment=CONSTRUX_DEPLOY_ALLOWED_SIGNERS=<file>`
(an SSH allowed-signers file) in a drop-in under
`/etc/systemd/system/construx-deploy.service.d/`.

**It pulls; nothing pushes to it.** That is the security argument for this shape
rather than a GitHub Actions deploy. No inbound port is opened, and no machine
outside this host holds a credential that reaches the Docker socket. An Actions
deploy would mean storing an SSH key with root-equivalent access to a VPS that
also hosts two other live sites, reachable by anybody who can push to the
repository or compromise a third-party action. The cost is latency: a push is
live within the timer interval instead of instantly, which on a deploy that
takes minutes to build is not the part worth optimising.

**The rollback window is deliberately narrow.** It reverts only when the new
build never reached `/readyz`. See the section below for why that is the only
window where an automatic rollback is safe — replay finishes before readiness
and appends nothing, so a container that never became ready never wrote an
event, and the previous image can replay the same journal it could before. A
failure *after* readiness is left to a person with this document open.

**It does not check that CI was green**, and cannot: the repository is private
and this host holds no GitHub credential, on purpose. The boot check catches
anything that stops the container starting; a change that boots fine and breaks
a page will deploy. That is the same exposure as a manual deploy, arriving
sooner — so watch the CI badge, not the site.

#### A new host, from nothing

`deploy/provision.sh` is the steps of this document as one idempotent script,
for a Debian or Ubuntu host with nothing on it:

```bash
git clone --branch <tracked branch> <repository> /srv/construx/app   # or let --repo do it
sudo /srv/construx/app/deploy/provision.sh --front gateway \
     --domain example.com --email ops@example.com --postgres
```

It installs Docker from Docker's own repository, lays out `/srv/construx`,
writes `.env` from `.env.example` **only if there is none** (mode 600, with a
JWT secret, an evidence key and a signing key generated for this deployment),
sets `CONSTRUX_FRONT`, opens 80 and 443 under the gateway, installs the timer,
starts the platform with the same files autodeploy uses and waits for it, then
runs `deploy/env-check.sh` to list what only a person can supply — the mail
server, the off-host backup bucket. Run it again and it changes only what is
missing; an existing `.env` is never regenerated.

**A host replacing an existing deployment restores that deployment's `.env`
first.** A new signing key or evidence key would orphan every signature already
witnessed and every file already encrypted. Copy the generated keys off the host
the day they are made.

`CONSTRUX_FRONT` is how autodeploy knows which front door the host has: `edge`
(the default, a proxy that already exists, `compose.edge.yaml`) or `gateway`
(this deployment's own Caddy, `compose.gateway.yaml`, which publishes no port —
so readiness is asked inside the container). Never both.

#### Installing it, once

```bash
sudo cp /srv/construx/app/deploy/construx-deploy.service /etc/systemd/system/
sudo cp /srv/construx/app/deploy/construx-deploy.timer   /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now construx-deploy.timer
```

To point it at a different branch or checkout, drop an override rather than
editing the unit — `systemctl edit construx-deploy.service`:

```ini
[Service]
Environment=CONSTRUX_DEPLOY_BRANCH=main
Environment=CONSTRUX_APP_DIR=/srv/construx/app
```

#### Watching it

```bash
systemctl list-timers construx-deploy.timer   # when it last ran and next runs
journalctl -t construx-deploy -n 50           # the deploy history
journalctl -t construx-deploy -f              # follow a deploy as it happens
systemctl --failed                            # a failed deploy shows up here
sudo systemctl start construx-deploy.service  # deploy now, without waiting
```

A run with nothing to do prints nothing. That is deliberate: this fires 1,440
times a day, and a line per check would bury the deploys that matter.

A failed deploy that rolled back successfully still exits non-zero, so the unit
shows as failed. The site is up on the previous commit and the branch no longer
matches what is live — which is exactly the state somebody needs to be told
about rather than left to discover.

### Rollback

Redeploy the previous image. **The journal is forward-compatible and not
backward-compatible**: an older image replaying a journal containing an event
type it does not know refuses to start, which is correct — it is the closed
catalogue doing its job. So a rollback across a release that added an event type
needs the journal rolled back with it, from the backup taken before the deploy.

Take that backup before every deploy that changes the event catalogue. Check
with `git diff <previous>..HEAD -- backend/src/goldenthread/eventTypes.ts`.

### Restart

Safe at any time. `SIGTERM` stops the listener, then closes the journal. Every
acknowledged event is already flushed — the close is tidiness, not the thing
that made the data durable.

`tini` is PID 1 in the image for exactly this reason: without an init, Node's
default `SIGTERM` handling as PID 1 is to ignore it, the graceful shutdown never
runs, and every deploy looks like a crash.

**How long a boot takes is the tail, not the record.** Boot reads the whole
journal (every event has to be in memory) but rebuilds the state from
`<journal>.snapshot` where one exists and agrees with the journal — the same
event count, the same last event, every chain head where the journal's
prefix leaves it — and replays only what was written after it. The banner
says so: `N events restored (M from the snapshot taken …, K replayed)`. A
snapshot that is torn, edited or disagrees is refused with a `[snapshot]`
line on stderr and the whole journal is replayed; nothing depends on it. The
timer takes one every `LEDGER_SNAPSHOT_INTERVAL_MINUTES` (default 60) once
`LEDGER_SNAPSHOT_MIN_EVENTS` (default 1,000) have been written since the last;
*Take a snapshot now* on the Event Store screen takes one on demand, and the
screen shows what the next boot would replay. The backup ships the snapshot
with the journal; a restore without one is a full replay, which is slower
and equally correct.

### Backup

The record is four append-only files, a key file and two directories, all under `/data`:

| Path | What it is | Without it |
|---|---|---|
| `ledger.jsonl` | The hash chain — every governed event | There is no record |
| `ledger.jsonl.acu` | The ACU wallets: every grant, hold and charge | Wallets forget their debits and customers get AI the platform already paid for |
| `ledger.jsonl.views` | Blog page views | Counters restart at zero |
| `ledger.jsonl.revoked` | Sessions revoked before they expired | Every revoked refresh token works again for the rest of its seven days |
| `ledger.jsonl.keys` | The keys that seal records which can be erased (residents' evacuation cases), each sealed under the platform secret. Rewritten whole on each change, so an erased record's key is gone from it | Every sealed record is unreadable for good: there is no other copy of a key |
| `ledger.jsonl.snapshot` | The ledger's state as at an event count, so boot replays only the tail | Boot replays every event; slower, equally correct |
| `evidence/` | The files the chain's hashes point at | A record that proves documents nobody holds any more |
| `site-media/` | The landing page's own pictures | The public site loses its images |

`deploy/autodeploy.sh` takes all six from the running container before every
deploy, as one set stamped with the time, and keeps the newest
`CONSTRUX_BACKUP_KEEP` sets (default 14) on the host. It used to copy the
first two only, for ever, into a directory nothing pruned — on the same disk
the journal needed.

```bash
# The same set by hand, from the host, against the running container.
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
docker exec construx sh -c 'cat /data/ledger.jsonl' > ledger-$STAMP.jsonl
for SIDE in acu views revoked; do docker exec construx sh -c "cat /data/ledger.jsonl.$SIDE" > $SIDE-$STAMP.jsonl; done
docker exec construx sh -c 'cd /data && tar cf - evidence site-media' > files-$STAMP.tar
```

Because the journal files are append-only, a copy taken while the service is
running is a valid prefix of the record: it may miss events written during the
copy and cannot contain a half-written earlier one. A torn final line in a
backup is handled on load exactly as a torn line from a crash.

**A copy on the same host is not a backup.** It survives a bad deploy and
nothing else. The platform ships the record off the box itself where an
object store is configured (`OBJECT_STORE_*`): every `BACKUP_INTERVAL_MINUTES`
(default six hours) it writes one set under `BACKUP_PREFIX/<stamp>/` —
`ledger.jsonl`, `.acu`, `.views`, `.revoked`, `.snapshot` and `.keys` where they exist,
and `site-media/*` — each file in parts of `BACKUP_PART_MB` named
`<file>.part-0000`, `part-0001`, …, then `manifest.json` last, naming every
file, its size, its part count and its SHA-256. A set with a manifest is a
whole set. The newest `BACKUP_KEEP` sets (default 30) are kept there and
older ones pruned only after a new one lands. *Back up now* on Platform
operations makes the same run on demand; `GET /v1/admin/backups` is the
position; the watch rule `backup_offhost` fires when no set is younger than
two intervals, and in production when there is no object store at all.

Evidence is not in the set, deliberately: with an object store configured the
evidence store *is* that object store (the only store, never a cache in
front of the volume), so the evidence is off the host by construction. With
no object store there is nowhere to ship a backup either, and the readiness
screen says so under *Off-host backup*.

### Turning the off-host backup on

Six values and one command. Do it before the deployment holds a customer's
record, not after: everything above is inert until an object store answers.

**1. Make a bucket.** Any S3-compatible store — Cloudflare R2, AWS S3,
Backblaze B2, MinIO, Ceph. It must be **private**; nothing here needs public
read, and a public bucket is the whole record on the open internet. Create an
access key scoped to that one bucket with read, write, list and **delete** —
delete is not optional, because the rotation prunes sets beyond `BACKUP_KEEP`
and a key without it fills the bucket until somebody gets a bill.

**On AWS, the bucket and the key as code instead.** `deploy/terraform` makes
exactly what this step describes — private (every public-access switch on, ACLs
off, anything not over TLS refused), versioned with a 30-day window to recover
a deleted copy, encrypted, and one key scoped to that bucket with list, put,
get and delete only — and prints step 2's lines. From a machine holding an AWS
administrator's credentials (never the host):

```
cd deploy/terraform
terraform init
terraform apply -var bucket_name=<globally-unique-name> -var region=<a region the host is not in>
terraform output -raw env_lines     # the six lines for step 2
```

The state holds the key's secret: keep it where the host's `.env` is kept, never
in the repository (`.gitignore` refuses `*.tfstate*`). Then carry on from
step 3. R2 and B2 stay the hand-made path above.

**2. Put the values in `.env`.** Append, never rewrite: the file already holds
secrets that cannot be regenerated without consequences.

```
OBJECT_STORE_ENDPOINT=https://<account-id>.r2.cloudflarestorage.com
OBJECT_STORE_REGION=auto
OBJECT_STORE_BUCKET=construx-record
OBJECT_STORE_ACCESS_KEY_ID=<key id>
OBJECT_STORE_SECRET_ACCESS_KEY=<secret>
OBJECT_STORE_PATH_STYLE=true
```

The endpoint is the **host only** — no bucket in it, no trailing slash; either
puts the bucket in the signed path twice and produces a signature mismatch
that reads as *the security token is invalid*, an error about credentials for a
bug about punctuation. On R2 the region is the literal string `auto` and path
style is `true`; both are wrong by default and both fail the same misleading
way. On AWS use the real region and `OBJECT_STORE_PATH_STYLE=false`.

**3. Prove it before anything depends on it.**

```
./deploy/object-store-check.sh /srv/construx/app/.env
```

The platform runs TypeScript with no build step, so the check needs a Node that
strips types. It tries the host's, and where that cannot — this deployment's
host carries Node 20 and answers `ERR_UNKNOWN_FILE_EXTENSION` — it runs inside
the `construx` container instead, passing the values from the file rather than
the ones that container booted with. Set `CONSTRUX_CONTAINER` if yours is named
differently. With neither available it says so instead of printing a stack.

It writes one small object under `BACKUP_PREFIX/.preflight/`, reads it back,
compares the bytes, finds it in a listing, deletes it and confirms it is gone —
then removes it whatever happened. No secret is printed and nothing else in the
bucket is read or touched. Exit 0 means the credentials are good for everything
the platform asks of them; exit 1 names the step that failed in the store's own
words.

Run it rather than restarting and reading a screen. Readiness can only say
*configured*, which a typo, a key with no write permission and a bucket the
endpoint does not serve all satisfy equally — and a wrong secret then sits
unnoticed until the first set is missed, so the first news of it arrives from
the alarm that exists for a lost volume.

**4. Restart, then confirm a set actually landed.**

```
docker restart construx
# within BACKUP_INTERVAL_MINUTES, or press "Back up now" on Platform operations
curl -s -H "authorization: Bearer $OPERATOR_TOKEN" "$PUBLIC_BASE_URL/v1/admin/backups" | head -40
```

*Off-host backup* on System Control turns green, and `deploy/env-check.sh`
stops reporting it. **Then drill the restore** — `deploy/restore-drill.sh`
below, on the first set and afterwards on a calendar. A backup nobody has
restored is a backup nobody knows they have.

### Restore

1. Stop the service.
2. Put the files on the volume at `LEDGER_JOURNAL_PATH`,
   `LEDGER_JOURNAL_PATH.acu`, `.views`, `.revoked` and `.keys`, and unpack the tar into
   `EVIDENCE_STORE_PATH` and `SITE_MEDIA_PATH`.
3. Start it.

Restoring a set brings the record back to the moment it was taken, **erasures
included**. A resident's evacuation case erased after that moment is readable
again, and the record no longer says it was erased. Tell the companies
concerned the time of the set restored so they can erase those cases again.
At boot the platform destroys the key of every case the restored record says
is erased (`[keys] … erasure(s) finished`).

**From the object store.** Fetch the set and reassemble each file from its
parts in order; the manifest's hash says whether the reassembly is right
before the service is asked to replay it.

```bash
# Any S3 client. The AWS CLI against an S3-compatible endpoint:
STAMP=20260906T060000Z
aws --endpoint-url "$OBJECT_STORE_ENDPOINT" s3 cp --recursive "s3://$OBJECT_STORE_BUCKET/backups/$STAMP/" ./restore/
cd restore
for NAME in $(jq -r '.files[].name' manifest.json); do
  mkdir -p "$(dirname "$NAME")"
  cat "$NAME".part-* > "$NAME"
  echo "$(jq -r --arg n "$NAME" '.files[] | select(.name==$n) | .sha256' manifest.json)  $NAME" | sha256sum -c -
done
```

Then step 2 above: the `ledger.jsonl*` files onto the volume at
`LEDGER_JOURNAL_PATH`, `site-media/` into `SITE_MEDIA_PATH`. The evidence is
already in the object store under its tenancy prefixes and needs no restore.

**It has been drilled, and timed.** `backend/tests/restoredrill.test.ts` runs
the procedure below on every test run: a real backup goes to an object store,
comes back part by part, each file is reassembled in order and checked against
the manifest's hash, and a ledger boots from the result. It asserts the restored
record is the same record — same event count, same chain head, same entity state
hashes — and prints what it took:

```
# restore drill: 700 events, 2 files, 1277KB, reassembled and replayed in 146ms
```

That is the fetch, the reassembly, the hash check and the replay. It is not
the whole recovery: it does not include provisioning a host, pulling the image,
or the transfer time from a real object store across a real network, and a
production journal is larger than a seeded one. Treat 146ms as the *floor* the
platform contributes, and measure the rest on the host the first time the
script below is run. What it removes is the possibility that a set does not
restore at all, which is what an untested backup actually risks.

The same run asserts the two refusals an operator depends on: a journal with an
event removed from the middle does not replay, and a torn final line — a crash
between the write and the fsync — leaves everything before it intact.

**The browser half is drilled too.** `tools/outbox.mjs` boots a gateway, opens
Chromium, signs in and drives `frontend/lib/outbox.js` — the real module, in a
real browser, against a real server. It captures a 5MB file, kills the
connection between parts, and asserts the platform still holds the parts that
arrived, names the ones it wants, and that the *device keeps the file*; then
that the next flush sends only the missing parts. It needs a driver that is not
a project dependency:

```bash
npm install --no-save playwright-core
node tools/outbox.mjs
```

That path had no executable coverage at all until it was written: the backend
suite proves the server half and reads the frontend only as text.

### Telemetry that outlives the container

The boot banner says `Telemetry local only — counters and the security stream
die with this container` until a collector is configured. To give it one:

```bash
docker compose -f deploy/compose.yaml \
               -f deploy/compose.telemetry.yaml \
               --env-file .env up -d
```

That adds an OTLP collector on the compose network and points
`OTEL_EXPORTER_OTLP_ENDPOINT` at it. It is deliberately **not** published to the host: an
OTLP endpoint anybody can reach is an endpoint anybody can write metrics into,
and metrics somebody else wrote look exactly like yours. It writes Prometheus'
scrape format on `9464` inside the network and a rotating JSON record on a
volume.

No dashboard is shipped. The platform's own Operations and System screens
already answer "is telemetry reaching a collector, what is queued, what has been
dropped" from `/v1/admin/telemetry/egress`; point whatever you use at the
Prometheus endpoint for the rest.

### A front door with TLS

For a host that has no reverse proxy yet:

```bash
CONSTRUX_DOMAIN=your.domain CONSTRUX_TLS_EMAIL=you@example.com \
docker compose -f deploy/compose.yaml \
               -f deploy/compose.gateway.yaml \
               --env-file .env up -d
```

Caddy obtains and renews the certificate itself. Port 80 is open because that is
how issuance and renewal work, not as a courtesy redirect — closing it breaks
renewal ninety days later, silently.

**Use this or `compose.edge.yaml`, never both.** Two things cannot own 443.
`compose.edge.yaml` is for the other case: a proxy that already exists on the
host, which this platform joins by container name.

Under the gateway the platform publishes nothing to the host at all — there is
no port for anything else to find, including the plain-HTTP one the base file
binds to loopback. Set `TRUSTED_PROXY_CIDRS` so the platform reads the
forwarded client address; without it every request appears to come from the
gateway and one abusive client rate-limits everybody.

### Failover: the writer lease

With `LEDGER_POSTGRES_MODE` set to `primary` or `follower`, which process may
extend the chain is decided by a lease in the database rather than by the file
beside the journal. Read it with:

```sql
SELECT holder, token, host, pid, expires_at FROM writer_lease WHERE id = 'ledger';
```

- **`expires_at` in the future** — that host is the writer. A follower will not
  take over while it keeps renewing.
- **`expires_at` in the past** — the writer stopped without releasing. The next
  standby to poll takes it, on a **higher token**, and starts writing without a
  restart. Nothing needs doing.
- **`token` jumped and you did not plan a failover** — a primary lost its lease
  and something else took it. Look at why the primary stopped renewing: a long
  pause, a network partition, or a host that was killed. The old primary is
  fenced out by number and cannot write, whatever it believes.

A process that finds it has lost the lease logs `LEDGER_LEASE_LOST` and refuses
writes with 503 while continuing to answer reads. That is the safe state, not an
outage to work around: restart it and it comes up as a follower.

**Drill the container too.** `deploy/restore-drill.sh` takes a backup set,
boots a second container from the live image against a throwaway volume on a
port of its own, waits for `/readyz`, reads how many events replayed, and
removes everything it made. The live container is never touched. Run it after
the first backup and then on a calendar; a set that does not restore is a
finding, and the drill is where it should be found.

The script was written against this compose deployment, and
**the first run on the host is the first drill** — the build sandbox has a
working Docker daemon but no route to a registry, so the image cannot be built
or pulled there. What
was proven there instead, on 2026-09-08, is the drill without the container: a
set cut the way the deploy script cuts one, staged into an empty directory, and
booted with the environment list read out of `restore-drill.sh` itself. It
answered `/readyz` in 1.3 s having restored 700 events into 530 entities, 14
users across 2 tenancies and 45 ACU entries. So the set restores and that
environment list is sufficient to boot in production mode; the image, the
entrypoint and the volume's ownership are what the host run still proves.

Boot verifies as it replays: every chain hash recomputed from its predecessor,
every state hash from the applied patch. **A journal that has been altered
refuses to load**, and refusing to start is the correct response — a platform
that boots on a broken chain is one that will be asked to prove something from
it later.

The errors are specific:

| Code | Boot | Meaning |
|---|---|---|
| `JOURNAL_CHAIN_BROKEN` | **refuses** | An event is missing, reordered, or the file was altered |
| `Journal … is corrupt at line N` | **refuses** | Unparseable line that is *not* the last one — real corruption, not a torn write |
| `records state hash … but its patch produces …` | continues | An event's recorded after-state hash disagrees with the state its own patch produces, *and its chain hash verifies*. See [State-hash discrepancies on replay](#state-hash-discrepancies-on-replay) — the platform boots, takes the patched state, and reports it |

The third row was tabled as JOURNAL_STATE_MISMATCH until the Gate 1 runbook
walk. Nothing raises that string, so an operator grepping a log for it would
have found nothing and concluded the failure was something else — and the row
sat beside two refusals, implying this one also stops the boot when it does
not.

### Clearing what testing left behind

Two situations, two answers, and neither is "delete the events". The record
is append-only by construction: nothing in the product removes an event, and
nothing should.

**A test tenancy on a deployment that is otherwise real.** Somebody signed up
to try the product — a trial tenancy with a couple of identities, a few
unsettled top-up requests, a trial grant — and the Command Center now reports
it as the business. Close it from Tenants & Users (**Close** on its row,
`POST /v1/admin/tenants/:tenantId/close`). Closure cancels the subscription,
deactivates and schedules erasure for every identity, empties the wallet,
raises whatever refund is owed (nothing, for a trial that paid nothing in), and
**cancels every top-up still awaiting payment** (`TOPUP_CANCELLED`). From that
moment the closed tenancy is counted in nothing on the Command Center — not the
tenancy total, not the identities, not the money awaited, not "What lands
next" — and its row stays on the register marked closed, which is where the
record of it lives. The trial credit it was given still counts against the
month's trial budget, because it was given.

**Everything, before launch.** A deployment that has only ever been tested and
is about to take its first customer should start from an empty record rather
than a closed one. With the service stopped:

```bash
# Keep what was there. Moving, not deleting: the files are the record of the
# testing, and a fresh start is not a reason to lose it.
STAMP=$(date -u +%Y%m%dT%H%M%SZ)
mv "$LEDGER_JOURNAL_PATH"        "$LEDGER_JOURNAL_PATH.pre-launch-$STAMP"
mv "$LEDGER_JOURNAL_PATH.acu"    "$LEDGER_JOURNAL_PATH.acu.pre-launch-$STAMP"
mv "$LEDGER_JOURNAL_PATH.views"  "$LEDGER_JOURNAL_PATH.views.pre-launch-$STAMP"   # if present
```

Then start the service. Boot finds no journal, writes a new one, and seeds only
what the environment says to seed: the platform tenancy and the operator named
by `PLATFORM_OPERATOR_EMAIL`, and the demonstration if `DEMO_TENANCY_ENABLED`
is not `false`. Set it to `false` on a deployment that should show no
demonstration at all. Every operator will need to enrol their authenticator
again, because the enrolment is on the record that was moved aside.

With `LEDGER_POSTGRES_MODE` set to `mirror` or `primary`, the database holds
the same record and must start fresh too, or boot in `primary` mode will
replay the testing back in: point `POSTGRES_DATABASE` at a new database with
`deploy/postgres/schema.sql` applied, or restore the existing one from the
backup taken before testing began. Site media under `SITE_MEDIA_PATH` is not
part of the record and stays.

### The ledger store: the record in Postgres

Off by default. With `LEDGER_POSTGRES_MODE` set and the `POSTGRES_*` variables
pointing at a database that has had `deploy/postgres/schema.sql` applied, every
event the ledger commits is shipped to Postgres in commit order, one transaction
each, behind the commit. The journal on the volume stays the write-ahead log in
every mode: a commit is on the volume before it is acknowledged, and the
database is brought up to date behind it. The lag is on the Event Store screen
and in `/v1/admin/events` under `store`, never hidden.

**Bringing a deployment onto it, in order.**

1. Apply `deploy/postgres/schema.sql` to the database (idempotent; it adds the
   store's columns and tables to a database already holding the log). Give
   `construx_app` a login and set `POSTGRES_PASSWORD`. `POSTGRES_TLS=require`
   unless the database is on loopback.
2. Set `LEDGER_POSTGRES_MODE=mirror` and restart. Boot probes the database
   before it reads the journal and refuses to start if the schema is missing or
   the database is unreachable. The banner says `Postgres mirror: came up from
   the journal, N events shipping now`; the Event Store screen shows the count
   in Postgres climbing to the count in the ledger. Nothing about the restart
   changes: it still replays the journal.
3. When the screen says the two agree, set `LEDGER_POSTGRES_MODE=primary` and
   restart. Boot now replays the **database**, ships whatever the journal holds
   beyond it (the tail a crash left unshipped), and — on a host whose journal is
   shorter than the database — rewrites the journal from the database so a boot
   without the database can still replay.

**The database on the same host.** With no managed Postgres to hand, set
`CONSTRUX_POSTGRES=on` with `POSTGRES_ADMIN_PASSWORD`, `POSTGRES_PASSWORD` and
`LEDGER_POSTGRES_MODE=mirror` in `.env` (`provision.sh --postgres` does all
four). Autodeploy then adds `deploy/compose.postgres.yaml`: Postgres 16 on a
network with no route out and no published port, `schema.sql` applied on every
deploy (it is idempotent, and `verify.sh` and CI apply it twice to keep it so),
the platform connecting as `construx_app` with the superuser's password blanked
in its environment, and a `pg_dump` beside each journal backup. Autodeploy
refuses `on` with the store off rather than run a database nothing writes to.
Move to `primary` as in step 3. Verified by destroying the journal's volume
under `primary` and watching the platform come back from the database.

**Failover to a new host.** Give it an empty volume, the same `POSTGRES_*` and
`LEDGER_POSTGRES_MODE=primary`, and start it. It replays the whole record from
the database and writes itself a journal. Two things do **not** come from the
database and must be copied from the old volume: `LEDGER_JOURNAL_PATH.acu`, the
ACU wallet's own ledger (a separate double-entry ledger by a settled decision —
without it every wallet starts at zero, which hands customers AI the platform has
paid for), and the blog view counts. Stop the old process first; two processes
extending the chain is the one thing this does not make safe, and the database
will refuse the second's events rather than fork.

**A warm standby: follower mode.** A second process on another host with the
same `POSTGRES_*`, `LEDGER_POSTGRES_MODE=follower` and no journal. It replays
the whole record from the database at boot, then polls the database every
`LEDGER_FOLLOW_INTERVAL_MS` (default 2000) for what the primary has shipped and
applies each batch — verifying every hash exactly as a boot does — and rebuilds
the identities, API keys and branding behind it. It answers every read; a
token minted by the primary works on it because the two share `GATEWAY_JWT_SECRET`.
(It was written here as AUTH_JWT_SECRET until the Gate 1 runbook walk — no
backticks on that one, deliberately: it is a variable the platform has never
read, and the walk asserts that every name in backticks resolves to something
real. Naming a dead variable as though it were live is the defect, not the
cure: an operator who set it would have
stood up a follower on a *different* signing key and every session token from
the primary would have been refused on it — the exact opposite of what this
sentence promises, discovered during a failover.)
It refuses every command with `503 LEDGER_FOLLOWER`, sign-ins included (a
sign-in records the device it came from), and the ledger itself refuses too, so
no scheduler on the standby can extend the chain. Its banner says `FOLLOWER`;
the Event Store screen shows how far behind the database it is and when it
last applied; `/readyz` says the same under `ledger.store`. The ACU wallets are
not in Postgres and read as empty on a follower — it cannot quote or run an AI
action, which it could not do anyway, being unable to write.

**Two servers taking writes: a follower that forwards.** Set
`LEDGER_PRIMARY_URL` (the primary as the follower reaches it, e.g.
`http://10.0.0.5:8080`) and `LEDGER_FORWARD_SECRET` on the follower, and the
same `LEDGER_FORWARD_SECRET` on the primary. Each follower then takes commands
as well as reads: it hands every command to the primary as it arrived, the
primary records it, ships it to Postgres before answering and says how long its
record now is, and the follower polls the database until its replica is that
long before answering — so a person behind a load balancer reads back what
they just did through whichever server took it. The answer carries
`x-ledger-forwarded: primary` and `x-ledger-caught-up: true`; `false` means
the replica had not caught up within `LEDGER_FORWARD_CATCHUP_MS` and the
command *was* recorded. Put the follower's address in the primary's
`TRUSTED_PROXY_CIDRS`, or every forwarded caller is rate-limited as the
follower. The chain still has one writer — that is what keeps it a chain — and
`backend/tests/twoservers.live.test.ts` proves it as two real processes on one
real Postgres: commands to both at the same moment, one record that verifies.
With the primary down the follower answers reads and refuses commands with
`502 LEDGER_PRIMARY_UNREACHABLE` (whether the primary recorded an in-flight
command is unknown, so a client retries under the same Idempotency-Key, which
the primary answers from its record). Failover is unchanged: promote a
follower, then point the others' `LEDGER_PRIMARY_URL` at it.

**Failover with a follower.** Stop the primary — the database refuses a second
writer's events rather than forking, but stopping it first is what keeps the
last unshipped events from being lost; check the primary's Event Store screen
says `Postgres holds every event the ledger holds` before it goes, or accept
that its unshipped tail stays in its journal for later. Then restart the
follower with `LEDGER_POSTGRES_MODE=primary` and a `LEDGER_JOURNAL_PATH` on its
volume. It replays the database (already loaded, so the boot is a boot and not
a migration), writes itself a journal, and takes the writes. Copy
`LEDGER_JOURNAL_PATH.acu` and the view counts from the old host as for any
failover. Point traffic at it.

**A follower halted.** The screen says *Following has stopped* and the position
carries `halted`. The database's record no longer follows what the follower
holds — a gap in the sequence, an event with no body, or a chain that does not
verify from where the follower stands, which happens when something wrote to
the follower's ledger locally (it should not be able to) or the database was
edited. Nothing is wrong on the primary. Restart the follower; it replays the
database afresh.

**The ledger store halted.** The screen says *Shipping to Postgres has stopped*
and the position carries `halted`. The database refused an event for a reason a
retry cannot change — SQLSTATE 23xxx is the chain trigger or a unique index
(another process has extended this chain in the database, or it has been
edited), 42501 is the tenant trigger, 22xxx is a value a column would not take.
Nothing is dropped: every unshipped event is in the journal. Find and stop the
other writer, or restore the database from its own backup to the position the
journal agrees with, then restart; the boot ships the tail.

**The journal and the store diverge.** Boot in primary mode refuses with
`the journal on this volume and the database diverge at event N`. The two
records share a prefix and then differ, which means two processes extended the
record separately. Decide which record is the true one — the one whose events
were acknowledged to people — and either replace the journal with the database's
(delete the journal, boot in primary) or replace the database's tail with the
journal's (restore the database to a backup taken before event N, boot in
mirror, which ships the journal forward). Do not edit either file.

**Retries.** A database that is down does not stop the platform. Commits carry
on into the journal, the queue grows, the screen shows it, and shipping resumes
with backoff when the database answers. `[ledger-store] shipping failed and will
be retried` is logged once per distinct failure.

### Converting Revit and Navisworks models

Neither format is published, so the platform converts them through Autodesk's
own service (APS Model Derivative) rather than guessing at them. A Revit model
comes back as an IFC, registered beside it as a model of its own and read like
any IFC — elements, storeys, geometry, clash detection — and as an element tree
by category; a Navisworks file comes back as its element tree, by source file
and layer.

**Turning it on.** Create an app at aps.autodesk.com with the Data Management
and Model Derivative APIs, then add to `.env` and restart:

```
APS_CLIENT_ID=<the app's client id>
APS_CLIENT_SECRET=<its secret>
APS_REGION=EMEA          # or US: where Autodesk keeps the file and what it derives
```

The file leaves this deployment for Autodesk's, and Autodesk bills the app's
account per translation, so nothing is sent on its own: a person presses
*Convert with Autodesk* on the model's row on the Design screen, which is
recorded (`MODEL_CONVERSION_REQUESTED`, naming them), then *Collect the
conversion* a few minutes later (`MODEL_CONVERTED`). A refused key reads
`APS_REFUSED`; an unreachable service `APS_UNREACHABLE`; a translation Autodesk
could not do is recorded as failed with Autodesk's own message, and can be sent
again. Only one of the two credentials set is an advisory at boot.

### Subcontract agreements: signing, finalisation and delivery

Suppliers sign their subcontract agreement in the platform before their work is
released. What the operator looks after:

- **A mail relay** (`SMTP_HOST`). Without one, organisations' main addresses
  cannot be verified (`MAIL_NOT_CONFIGURED`), so nothing can be issued for
  signature; an executed agreement's copies are recorded as FAILED with "No mail
  relay is configured" and are sent again from the Agreements card once it is.
  Bounces come in through the newsletter's signed bounce route
  (`POST /v1/newsletter/bounces/inbound`); a Message-ID beginning `agr.` is an
  agreement copy and marks only that recipient.
- **A malware scanner** (`ANTIVIRUS_CLAMD_HOST`). Without one, signature scans are
  checked as images and rebuilt from their pixels and recorded NOT_SCANNED. With
  one that is down, a scan is quarantined (PENDING_SCAN) and nothing is signed
  with it until it has been scanned; the sweep retries.
- **The sweep** (`AGREEMENT_SWEEP_MINUTES`, primary only): lapsed signing
  windows, revisions every party has signed whose executed PDF is not yet made
  (after a crash or a store outage), copies not yet sent, quarantined scans.
  A revision stuck in FINALISING shows on the coordination exception board with
  the reason; fix the cause (usually the evidence store) and press *Finalise
  again*, or wait for the sweep.
- **Storage.** Signature images live in the evidence store under the namespace
  `sig_<tenant>` (quarantine: `sigq_<tenant>`), encrypted like everything else
  and never named by an evidence record. Back them up with the store; deleting
  them makes finalisation of an unfinished revision fail.
- **The seal** (`AGREEMENT_SEAL_KEY_PEM`, `AGREEMENT_SEAL_CERT_PEM`). With both
  set, every executed PDF carries a PAdES seal any PDF reader checks; an
  agreement drafted for *advanced* signatures cannot be issued without it.
  Readiness shows the subject, the expiry and the SHA-256 fingerprint, and
  DEGRADED when the key and certificate do not match, cannot be read or have
  lapsed (finalisation then fails with the reason, and *Finalise again* works
  once it is fixed). Either a certificate for an electronic seal from a trust
  service — the seal is then the operating company's and readers recognise it —
  or a self-signed one, which a reader shows as "issuer not trusted" and is
  checked by the fingerprint published to customers:

      openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes \
        -keyout seal.key -out seal.crt -days 1825 \
        -subj "/CN=<company> agreement seal/O=<company>"

  Set the two variables from those files (`\n` for newlines is accepted). Renew
  before the expiry readiness shows; executed PDFs already sealed stay valid.
  The key in a file is not a qualified signature creation device, so the seal is
  never a *qualified* electronic seal, whatever certificate it uses.
- **A qualified seal** (`AGREEMENT_SEAL_CSC_URL`, `AGREEMENT_SEAL_CSC_CREDENTIAL_ID`,
  `AGREEMENT_SEAL_CSC_TOKEN`, `AGREEMENT_SEAL_CSC_SECRET`). Buy a qualified
  certificate for electronic seals, issued to the operating company, from a
  trust service on the UK or EU trusted list that offers remote sealing through
  the CSC API v2; it gives a base URL, a credential ID, a way to obtain a
  service token and, for some credentials, a PIN. Set those instead of the key
  file. The platform reads the credential at start; readiness says whether the
  certificate makes it a *qualified* electronic seal (QcCompliance, QcSSCD,
  eSeal) and goes DEGRADED if the service refuses (an expired token most
  often: renew it and restart, or finalisation waits and retries). The host
  must reach the service. If the provider's token expires within hours, set up
  its renewal the provider's way before relying on it.
- **Trusted lists** (`QUALIFIED_TRUSTED_LISTS`, `QUALIFIED_TRUSTED_LIST_SIGNERS_PEM`,
  `QUALIFIED_TRUSTED_LIST_TERRITORIES`). Name the EU list of trusted lists
  and/or the UK list, and paste the certificates allowed to sign them: for the
  EU list, the signing certificates published in the Official Journal (C
  series) — check their fingerprints against the Journal, not against the
  list. The host must reach the list URLs and every national list followed.
  The platform reads them at start and every few hours; readiness lists each
  list read (territory, signer, next update) and goes DEGRADED while one fails.
  When the Commission rotates its signing certificate, the Journal announces
  the new one before use: add it beside the old one, then remove the old.
- **Qualified signatures** (`QUALIFIED_TRUST_ANCHORS_PEM`). Paste the CA
  certificates of the qualified trust services your signatories use, taken
  from the UK trusted list (or the EU's, through the EU List of Trusted Lists)
  — the CA that issues their qualified certificates. Readiness lists them and
  goes DEGRADED when one expires. When a signature is uploaded the platform
  asks each certificate's OCSP responder (a POST of the RFC 6960 request) and
  falls back to its CRL (a GET), both http/https, so the host must reach those
  addresses; with neither answering the upload is refused as "revocation
  unknown" (503) rather than accepted. The answers are kept with the signature,
  and *Validate signatures* re-checks from them without any network.
- **Signed PDFs.** A signatory may upload the PDF signed inside (PAdES)
  instead of a `.p7s`; the upload limit on that route is 48 MB, so a reverse
  proxy in front of the gateway must allow bodies that large on
  `/v1/subcontract-agreements/:agreementId/revisions/:version/qualified-signatures`. A refusal names what
  the signing tool changed besides the signature (a filled form field, a
  comment, a document time-stamp): sign again without it.
- **Time-stamping** (`AGREEMENT_TSA_URL`, `AGREEMENT_TSA_TRUST_PEM`, optional
  `AGREEMENT_TSA_CREDENTIAL`). Use a qualified time-stamping service from the
  trusted list. While it is configured, a signature that arrives unstamped is
  stamped before it is recorded; if the authority does not answer the upload
  is refused (503, try again) rather than recorded unstamped. Readiness says
  which applies.
- **The seal's public pages.** `/v1/agreement-seal/verify` is the address
  recipients are given; it serves the certificate to trust and a check of any
  PDF they hold. A new seal certificate (renewal) changes the fingerprint shown
  there: tell recipients, because older agreements stay sealed by the old one
  and the check then says "intact, but not this platform's current certificate".
- **Passkeys for advanced signatures.** The relying party is `PUBLIC_BASE_URL`'s
  host (or `AUTH_PASSKEY_RP_ID`): a signatory's passkey works only on that host,
  so changing it means signatories add their passkeys again before they can sign
  an advanced agreement.

### Secrets

Injected as environment variables by the platform. Never in the image, never in
the repository. `.env` is gitignored; `.env.example` carries names and safe
defaults and never a value.

`GATEWAY_JWT_SECRET` is the one that matters most: leave it at the development
default and every token the platform has ever signed is forgeable. A production
boot refuses to start on the default (`[boot refused]`); anything else is a
warning on the readiness screen.

**One secret, a key per purpose, each with an id.** Sessions, evidence links,
export verification tags, unsubscribe links and sign-up links each sign under
a key derived from the secret with HKDF under the purpose's own label
(`backend/src/identity/secrets.ts`). A key recovered from one purpose proves
nothing about another. Every signature is made under a key the platform can
name — the first eight hex characters of the SHA-256 of the secret — which a
session token carries in its header as `kid` and the readiness screen shows
under *Session signing secret*.

**Rotating it is two deploys, and signs nobody out.**

1. Generate the new value. Set `GATEWAY_JWT_SECRET` to it and
   `GATEWAY_JWT_SECRET_PREVIOUS` to the old one (several old ones are
   comma-separated). Deploy. From now everything is signed under the new key
   and verified against the new key, then the old: live sessions carry on,
   links in mails already sent still work, verification tags on documents
   already issued still verify. The readiness detail says a rotation is in
   progress and names the key ids.
2. When nothing signed under the old secret is still in circulation, clear
   `GATEWAY_JWT_SECRET_PREVIOUS` and deploy. Sessions last seven days
   (`GATEWAY_AUTH_REFRESH_TTL_DAYS`); sign-up and evidence links minutes; an
   **export verification tag lasts as long as the document does**, so a tag
   handed to a third party under the old secret stops verifying the day the
   old secret is dropped. Keep it in `_PREVIOUS` for as long as you honour
   those, or re-issue the documents.

The boot warns when `_PREVIOUS` still contains the current secret (the
rotation has not happened) or the published development default (anything
signed under it verifies until it is dropped). Signatures accepted under a
previous secret since boot, and under the pre-derivation form, are counted
on `GET /v1/admin/readiness` so you can see whether the old key is still
being relied on before dropping it.

---

## Configuration that decides whether this is production

| Variable | Production value | What goes wrong otherwise |
|---|---|---|
| `NODE_ENV` | `production` | The demonstration routes stay open and the MFA challenge code is returned in the login response for **every** account, not only the seeded ones |
| `DEMO_TENANCY_ENABLED` | leave it out — off is the default | See below. It is the one setting here that is a product decision rather than a correctness one. Setting it to `true` publishes a sandbox of fourteen fictional identities beside your real records |
| `LEDGER_JOURNAL_PATH` | a path on a mounted volume | **Every record is lost on restart** |
| `LEDGER_JOURNAL_FSYNC` | `true` | Events can be acknowledged before reaching the disk |
| `GATEWAY_JWT_SECRET` | a real secret | Every token is forgeable |
| `PUBLIC_BASE_URL` | the https origin | Signed links in email go out over cleartext |
| `AI_MODE` | `production` | Engines run deterministically with no provider spend |
| `MARKETING_RELEASE_ENABLED` | `true`, if you want a blog | Nothing is ever published except by hand. Off is the default and a correct state; it is listed because a deployment sat three weeks with a stale blog and no other sign of it. See below |

`assertProductionSafety()` checks all of these at boot and writes each failure
to stderr. It warns rather than exits, deliberately: a platform that refuses to
start on a misconfiguration converts a wrong flag into an outage. Read the boot
log on every deploy.

### The demonstration tenancy

**Off by default, and absent means off.** A deployment inherits no sandbox; one
exists only where somebody set the variable. `deploy/env-check.sh` warns when it
is on and says nothing when it is absent, and the readiness report shows it as
`DEGRADED` on a production deployment that has switched it on.

`DEMO_TENANCY_ENABLED=true` seeds the Meridian lifecycle at boot as a real
tenancy with twelve identities. Know exactly what it does before setting it:

- **Those twelve accounts become public.** Their addresses are
  `@meridian.example` and belong to nobody, so their one-time code comes back
  in the login response rather than by email — anybody may sign in as any of
  them. That is what a demonstration is. It reaches those twelve accounts and
  nothing else: a customer's account is unaffected, and no operator is
  reachable this way under any setting.
- **Anyone signed in as one of them can write to that tenancy.** It is a
  sandbox in a real ledger, separated from every other tenancy by the same
  isolation that separates two customers.
- **It spends AI budget.** Seeding runs a full lifecycle's AI steps against
  whichever providers `AI_MODE` selects — once per deployment, not per visitor,
  because a restart adopts the tenancy already on disk rather than seeding a
  second one. Visitors then spend from the same wallet.
  `DEMO_ACU_CREDIT_MINOR` caps it. When it empties the platform refuses to call
  a provider, which is normal behaviour and reads correctly on screen.
- **It does not reopen `POST /v1/console/session`.** That route hands an
  anonymous caller a working token with no challenge at all, and stays refused
  in production whatever this is set to. The two are deliberately not on the
  same switch.

The boot banner's `Demo` line reports which tenancy is serving, whether it was
seeded or adopted, and what is left in the wallet. Read it after switching this
on.

### Arming the daily content release

Off by default, and the reason the blog stopped: `MARKETING_RELEASE_ENABLED`
defaults to `false`, `startMarketingSchedule` returns on the first line of every
tick while it is, and a deployment that has never set it has never published a
post except by somebody pressing **Run today's release** on *SEO & content* by
hand. Readiness reports it as *Content release · NOT_SET* and the release card
says so in red, but nothing arms it on your behalf — a marketing agent that
armed itself at boot would publish from a laptop, a CI run and a restored
backup.

**1. Append to `.env` on the host.** The same file every other setting lives in:
`/srv/construx/app/.env`, gitignored, read by compose through `env_file:
../.env`. Append, never rewrite.

```bash
cd /srv/construx/app
cat >> .env <<'SETTINGS'

# The daily content release.
MARKETING_RELEASE_ENABLED=true
# UTC weekdays it may run on. 1 = Monday … 7 = Sunday. Empty is every day.
MARKETING_RELEASE_DAYS=1,3,5
SETTINGS
```

Check it went in once and only once — a second `MARKETING_RELEASE_ENABLED` lower
in the file is the one that wins:

```bash
grep -c '^MARKETING_RELEASE_ENABLED=' .env   # must print 1
```

**2. Restart the stack so the process reads it.** `.env` is read at boot, and
autodeploy fires on a new commit rather than on an edited file — so an `.env`
change with no push does nothing until something restarts. Use the same compose
invocation autodeploy uses, so the container comes back with the same overlays:

```bash
docker compose -f deploy/compose.yaml -f deploy/compose.edge.yaml                --env-file .env up -d
```

On a host running the gateway rather than an existing proxy, substitute
`-f deploy/compose.gateway.yaml` for `compose.edge.yaml`. Never both.

**2a. Check the container is running code that knows about these variables.**
`MARKETING_RELEASE_DAYS` was added at the same time as the readiness entry, so a
container built from an older commit reads `MARKETING_RELEASE_ENABLED` and
ignores the days entirely — it would publish every day, and readiness would have
no *Content release* row to show. `docker compose up -d` without `--build`
restarts the existing image; it does not rebuild one. Compare what is running
against what the branch says:

```bash
curl -s "http://127.0.0.1:${CONSTRUX_HOST_PORT:-8080}/readyz"   # "commit": "…"
git rev-parse HEAD
```

Different, or `unknown`? Let the timer catch up (`systemctl list-timers
construx-deploy`), or force the build now:

```bash
systemctl start construx-deploy    # the same script the timer runs
```

The boot log states both halves of the setting, and is the fastest read:

```bash
docker compose -f deploy/compose.yaml -f deploy/compose.edge.yaml \
               --env-file .env logs --tail=120 construx | grep -i 'Marketing'
```

`content release at 08:00 UTC, on UTC weekdays 1,3,5 (1 = Monday)` is the line
you want. `content release disabled` means the process did not read the value.

**3. Confirm it, on the platform rather than in the file.** *System → readiness*
should now read *Content release · CONFIGURED* and name the hour and the days,
and the release card on *SEO & content* should say `Armed: runs at 08:00 UTC on
Monday, Wednesday, Friday`. If it still says the timer is not armed, the process
did not restart or a second assignment lower in `.env` overrode the first.

**Set the days to match how fast the library is fed.** The release takes one
topic per run and correctly publishes nothing once every topic is covered, so the
catalogue is the supply: nineteen written topics is nineteen days of blog at
daily cadence and then a stale site again, or about six weeks at `1,3,5`. *SEO &
content* carries both numbers — **last published**, in days, and **material left
to publish** — and the sweep's *Editorial supply* check fails while there is
nothing left to write, which is the earliest point at which it can still be
acted on.

**Nothing is announced unless a channel is keyed.** With `MARKETING_RELEASE_ENABLED`
on and none of `MARKETING_ANNOUNCE_TO`, `LINKEDIN_ACCESS_TOKEN` or
`X_ACCESS_TOKEN` set, each post is composed, published and served on the site and
nobody is told it exists — readiness reports that as `DEGRADED` rather than as
configured, and the boot log carries the same warning.

---

## The site answers 502

A 502 is the reverse proxy saying it cannot reach the container. It is never
the application answering; the application answers 4xx and 5xx with a
problem+json body and a correlation id. Three causes, checked in this order
on the host:

```bash
# 1. Is the container running, or restarting in a loop?
docker ps -a --filter name=construx
# 2. What did it say on the way up? A crash loop shows the reason here.
docker logs --tail 100 construx
# 3. Does it answer on the host port compose published (CONSTRUX_HOST_PORT in .env)?
curl -sS http://127.0.0.1:${CONSTRUX_HOST_PORT:-8080}/readyz
# 4. Is it attached to the proxy's network? The proxy reaches it by name.
docker network inspect ${CONSTRUX_EDGE_NETWORK:-construx-edge} --format '{{range .Containers}}{{.Name}} {{end}}'
# 5. What did the last deploy do?
journalctl -u construx-deploy --since "2 hours ago" --no-pager | tail -60
```

- **Restarting, and the log ends in `[journal] …`** — another process holds
  the writer lock on the volume (a previous container that was not stopped),
  or the chain did not verify. Stop the other container; a chain failure is
  handled with the backup under "Restore".
- **Running, `/readyz` answers on the host port, but not in the inspect
  output** — the container was recreated and lost its attachment to the
  proxy's network. `docker network connect construx-edge construx` fixes it
  now; deploying with `-f deploy/compose.edge.yaml` makes the attachment part
  of the deployment so the next rebuild keeps it.
- **Running, `/readyz` does not answer on the host port** — the port in
  `.env` and the port the proxy points at have drifted. Both read
  `CONSTRUX_HOST_PORT`.
- **The deploy log says it rolled back** — the new image never reached
  `/readyz`; the reason is in step 2 of the container it tried.

## One hostname works and the other does not

One of `construxvg.com` / `www.construxvg.com` serves and the other gives a
browser error. It is almost never DNS. It is the certificate.

**Which one is canonical is a decision, not a default.** This deployment serves
`www.construxvg.com` and redirects the apex onto it, because the `www.` form is
what every published post, internal link and printed card already carries. The
opposite arrangement is equally valid. What is *not* valid is either name
failing, or `PUBLIC_BASE_URL` naming a different host from the one that serves —
see *Then point the platform at the serving host* below for what that second one
breaks. Read every `www.`/apex pair here as "the name that serves" and "the
other one".

**Why the redirect is not the fix on its own.** A redirect is HTTP, and HTTP
happens after the TLS handshake. A proxy presenting a certificate issued for the
apex, asked for the `www.` name, fails the handshake before it can send a `301`
anywhere. The name has to be *on the certificate* first, and a proxy that
obtains certificates automatically still only requests the names it has site
blocks for. So the fix is always: add the name to the site block, reload, then
redirect.

**This deployment's front door is not in this repository.** `deploy/Caddyfile`
carries a `www.` block, and autodeploy does not use it — it runs
`-f deploy/compose.yaml -f deploy/compose.edge.yaml`, which joins a proxy that
was already on the host. That proxy owns the domain, the certificate and the
redirect.

**On this host that proxy is `app-caddy-1`, and it is shared.** Its Caddyfile is
`/root/koda/app/Caddyfile` — a Koda deployment's file that grew to hold every
site on the box: `construxvg.com`, `nichefinderhq.com`, `etablix.com`,
`bitripay.com` with its `admin.` and `api.` hosts, and the Koda domain itself.
CONSTRUX is a guest in it. **Changes here are additive only**: append a site
block, never edit or reorder somebody else's, and never
`docker restart app-caddy-1` — that drops all of them while it comes back.
`caddy reload` is graceful, and a configuration that fails `caddy validate` is
refused with the running one left serving, which is what makes this safe to do
on a live box.

Find it:

```bash
docker network inspect construx-edge --format '{{range .Containers}}{{.Name}}{{"\n"}}{{end}}'
docker ps --format '{{.Names}}\t{{.Image}}\t{{.Ports}}'
```

Everything on that network except `construx` is a candidate; the one publishing
`0.0.0.0:443` is the front door.

### Caddy

Add the name to the existing site block, or give it its own:

```caddy
www.construxvg.com {
        redir https://construxvg.com{uri} permanent
}
```

```bash
docker exec <proxy> caddy validate --config /etc/caddy/Caddyfile
docker exec <proxy> caddy reload  --config /etc/caddy/Caddyfile
```

Validate before reloading. A Caddyfile that does not parse takes the running
configuration with it, and the apex goes down alongside the name that was
already broken.

### nginx with certbot

The certificate has to be reissued to cover both names — editing `server_name`
alone changes nothing about what is presented:

```bash
certbot --nginx -d construxvg.com -d www.construxvg.com
nginx -t && nginx -s reload
```

```nginx
server {
    listen 443 ssl;
    server_name www.construxvg.com;
    return 301 https://construxvg.com$request_uri;
}
```

### Traefik (including Coolify and Dokploy)

The router rule is where the name list lives:

```
Host(`construxvg.com`) || Host(`www.construxvg.com`)
```

In Coolify or Dokploy, put both hostnames in the application's Domains field,
comma separated, and redeploy. Traefik requests the certificate from the rule,
so a name absent from the rule is a name absent from the certificate.

### Then point the platform at the serving host

This half is not tidying. **`PUBLIC_BASE_URL` naming a host other than the one
that serves breaks passkeys outright.** `relyingParty()` in `backend/src/identity/passkeys.ts`
derives both the WebAuthn origin and the relying-party id from it, and a browser
compares the origin as an exact string. Name one host and serve another and
every passkey registration and every passkey sign-in fails.

The relying-party id has a second trap in it. Left to itself it is the serving
hostname, so a site on `www.` binds its passkeys to `www.` alone — never the
apex, never a later `app.` subdomain — and changing the id afterwards invalidates
every credential already registered. WebAuthn permits the id to be a registrable
suffix of the origin instead, so set `AUTH_PASSKEY_RP_ID` to the domain itself
and the credentials cover every hostname under it:

```
PUBLIC_BASE_URL=https://www.construxvg.com
AUTH_PASSKEY_RP_ID=construxvg.com
```

A value that is not the serving host or a dot-suffix of it is refused and the
host is used, because a wrong id fails at somebody's sign-in rather than at
boot.

Before changing it, check whether any passkey was ever registered — changing the
relying-party id invalidates existing ones, and that would be a real loss rather
than a tidy-up:

```bash
docker exec construx sh -c 'grep -c PASSKEY_REGISTERED /data/ledger.jsonl' || echo 0
```

Zero means nobody has one, which is the expected answer on a deployment where
they could never have worked. Anything else: the people holding them must
re-register after the change, and they should be told before it happens rather
than after.

Then the links, which go straight there instead of taking a redirect on every
sign-in email, webhook quote and payment return:

```bash
cd /srv/construx/app
grep -n '^PUBLIC_BASE_URL=' .env          # exactly one line, and it should be the apex
docker compose -f deploy/compose.yaml -f deploy/compose.edge.yaml \
               --env-file .env up -d
```

Blog posts already published carry whatever `PUBLIC_BASE_URL` was when they were
written. Those canonicals keep working through the redirect, and a search engine
consolidates them onto the apex; there is nothing to rewrite.

### Confirming it

```bash
curl -sSI https://www.construxvg.com/ | head -3     # 301, and no TLS error
curl -sS  https://construxvg.com/readyz             # the commit this deployment runs
openssl s_client -connect www.construxvg.com:443 -servername www.construxvg.com \
  </dev/null 2>/dev/null | openssl x509 -noout -text | grep -A1 'Subject Alternative Name'
```

The last one is the check that matters: the name has to appear in the
certificate's SAN list — Caddy issues a separate certificate per site block, so
a `www.`-only block correctly shows only `DNS:www.construxvg.com` there. Then *System → Operations → Open the public address*
reports the apex and the `www.` name separately, and readiness carries the same
finding on **Public address**.

## State-hash discrepancies on replay

Every event carries three hashes: the state before, the state after, and
the chain hash over the whole event including both. Replay recomputes all
three. Builds before 4 September 2026 could record an after-state hash the
patch beside it cannot reproduce, in two ways. A restarted process held the
ledger's own state objects in its working maps, and a routine in-place
change (`user.status = 'SUSPENDED'` on seat revocation) rewrote the
before-state the next commit diffed against — so the patch omitted the
change and the hash included it (seen on
construxvg.com at events 3634–3638, a tenancy closure on a restored
process). And the hash was taken over the object in memory rather than the
JSON written, so a `Date` or a `Buffer` in a proposal was hashed as one
thing and written as another. The ledger now freezes every state it holds,
the platform copies what it restores, and the commit path hashes the JSON
that is written — no new event can disagree with itself.

An event already written that way is not rewritten. On replay, where the
chain hash verifies — proving the event is as written — and the recorded
after-state hash still disagrees with the state its own patch produces, the
platform boots, takes the patched state as the state, and reports the
discrepancy on stderr and on the boot line:

```
[journal] event 3634 (01M1PH…, USER_DEACTIVATED on User 01M1M5…) records state hash sha256:e881… but its patch produces sha256:d4a1…. The chain hash verifies; the replayed state is the one its patch produces.
Ledger   /data/ledger.jsonl — 4,102 events restored into 1,207 entities, … — 1 STATE-HASH DISCREPANCY (see stderr)
```

An event whose chain hash does not verify is still refused, whatever its
state hash says: that is an altered record, not a writer's arithmetic. The
discrepancy stays on every boot as a matter of record; `docs/STATE.md`
names the build that wrote it.

The same events are named on the operator's screens, and the wording is
deliberate. Audit logs shows the chain **intact** with a warning notice
"Recorded state hashes that the events' own patches do not reproduce —
Etablix: 4 events"; the Golden Thread replay panel counts them as
"recorded-hash discrepancies (chain verified)". Neither says BROKEN or
altered, because nothing was: an event that verifies against the chain is
the event as written. A chain reported BROKEN is a different finding and a
different section of this runbook.

**If the estate screens answer `INTERNAL_ERROR` after a boot with
discrepancies** (Tenants & users, Onboarding queue, Customer value,
Predictive intel; the security stream shows `GET /v1/admin/tenants` and
`/v1/admin/forecast` as 500): the journal was written by a build whose
seat-revocation event dropped the subscription's package, and the restart
rehydrated a subscription with none. Builds from 4 September 2026 derive
the package from the tier on restore and write the package on every seat
event; deploy the current build. Nothing in the journal needs editing.

## The chain-break sweep and the newsletter suppression list

Two background behaviours an operator should know are running.

**`OPS_CONSISTENCY_SWEEP_MINUTES`** (default 60) runs the commercial
escalation over every open customer project on that interval: a break in the
bid-to-CVR data flow is raised as an exception to the tenancy's Commercial
Manager and Project Director without anybody opening the position. Platform
operations shows when it last ran, what it raised and what it skipped, and
"Sweep chain breaks" runs it now. Set it to 0 to leave escalation to the
people opening the screen. It never touches the platform tenancy or a closed
one.

**A newsletter address the relay refuses permanently is suppressed.** The
Newsletter screen lists it under "Who does not, and why" with the relay's own
reply; nothing is sent to it again until an operator presses "Try this
address again" on that row. A 4xx refusal is not suppression — the next issue
tries it again.

**Bounces that arrive later can come in from the relay.** Set
`NEWSLETTER_BOUNCE_SECRET` (`openssl rand -hex 32`, or on the credentials
screen), and have the relay — or a pipe on the bounce mailbox — post each raw
bounce message to `POST /v1/newsletter/bounces/inbound` with
`x-construx-bounce-signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`.
Only standard delivery status reports (`multipart/report;
report-type=delivery-status`) are read; an auto-reply is refused with 422. A
5.x.x failure suppresses the address, a 4.x.x one does not, a delay is ignored.
Without the secret the endpoint answers 503 to everything and bounces are
recorded by hand from the Newsletter screen, as before. Check from the host:

```sh
body="$(cat bounce.eml)"; t=$(date +%s)
sig=$(printf '%s.%s' "$t" "$body" | openssl dgst -sha256 -hmac "$NEWSLETTER_BOUNCE_SECRET" -hex | sed 's/.* //')
curl -sS -X POST --data-binary "$body" -H "x-construx-bounce-signature: t=$t,v1=$sig" https://<host>/v1/newsletter/bounces/inbound
```

## Health and observability

| Endpoint | Purpose |
|---|---|
| `GET /healthz` | Liveness. The process is up |
| `GET /readyz` | Readiness. The platform can serve, including AI control-plane state |
| `GET /v1/routes` | Every endpoint, its method and whether it needs a credential |
| `GET /status` | The public status page, read from the running process |

Every response carries `x-trace-id` and `x-correlation-id`. Errors are RFC 7807
`application/problem+json`. Metrics are grouped by route *pattern*, never by
path, so an id in a URL cannot produce one series per project.

### The external monitor

Every watch rule runs inside the process it watches, so a dead process
alerts nobody. Two things outside it, both needed:

1. **An HTTP check on `PUBLIC_BASE_URL/readyz`** from an uptime service, on a
   minute or two. It answers `503 NOT_READY` with the reasons when the
   process is up and cannot extend the record (journal refusing writes, the
   volume nearly full, mid-shutdown), and it proves the front door — the
   proxy's route to the container — which nothing inside can.
2. **The heartbeat.** Set `OPS_HEARTBEAT_URL` to a dead-man's-switch URL
   (healthchecks.io, Cronitor, Better Stack, Grafana OnCall's heartbeat, or
   your own). The process POSTs it every `OPS_HEARTBEAT_INTERVAL_SECONDS`
   (default 60) **only while the platform is live** — so the monitor raises
   on a dead process, a hung one, and a live one that cannot write. Set the
   monitor's grace to two or three intervals. `GET /v1/admin/watch` shows
   `heartbeat`: beats sent, ticks withheld and why, the last error.

Both can page the same place `OPS_ALERT_WEBHOOK_URL` does.

### Who is on call

Set the rota on *Risk & alerts* (`POST /v1/admin/oncall`: operators in
handover order, days each holds the pager, when period one starts). Time
decides the handover — period *n* since the start goes to operator *n* —
so nothing has to run at midnight. *Hand the pager to one person* is an
override with an end date and a reason; it lapses on its own. The rota and
every override are events on the platform's own chain (`ONCALL_ROTA_SET`,
`ONCALL_OVERRIDE_SET`), so "who was on call when it fired" is answerable
later. Every alert reaches the person on call first with the other
operators copied, names them in the mail body, and carries `onCall` in the
webhook JSON and `— on call: <name>` in its `text` line, which a PagerDuty
or Grafana OnCall events URL can route on.

### A guest's licence, a pass, and who pays for their AI

A person invited onto a project from another organisation never takes one
of the host's package seats. What the host may need to act on:

- **"Controller — Licence Required"** on the members table (Enterprise &
  Portfolio): the person was invited with Controller roles and no seat covers
  them. Their Controller roles are withheld and they hold participant access.
  The host's two acts are *Sponsor a pass* (`POST
  /v1/controller-passes/purchase`, needs `BILLING_ACU:U`, priced at
  `CONTROLLER_PASS.monthlyPriceMinor` a month and on the invoice as its own
  line) or *Reduce to participant*. The third option — the person's own
  organisation buying them a seat — needs nobody at the host: the hourly
  sweep re-checks and grants the withheld roles when a seat appears.
- **"Controller — Licence Expired"**: the seat at home was released or the
  pass ran out. The same two acts apply; the roles are already withheld.
- **A guest cannot run AI** (`ACU_SPONSOR_REQUIRED`, `ACU_SPONSOR_APPROVAL_
  REQUIRED`, `ACU_LIMIT_EXCEEDED`, all 402): nobody has agreed to pay, the
  home organisation has not yet approved, or the allowance is used up. *AI
  sponsor* on the member's row asks the home organisation (their
  administrators decide on Team & Access, under *Our people on other
  organisations' projects*) or sponsors from the host's own wallet.
- **A membership past its end date** is ended by the hourly consistency
  sweep (`memberships` on its position), which also expires passes and
  lapses licences. Nothing waits for a request.

---

## A payment webhook is refusing deliveries

"The Stripe webhook is not working" is true of eight causes with eight
different fixes. Do not guess between them — the deployment names the one it
actually issued.

**Read the verdict.** Sign in as the operator and open *Billing & invoices*.
The card and mobile-money panels each carry a state, why, what to do next, and
whether money is at risk. It is the same content the API publishes on
`GET /v1/admin/payments` under `cardPayments.diagnosis`, so a shell works too.

The states, and what each means:

| State | What it is |
|---|---|
| `HEALTHY` | Deliveries are verifying. Nothing to do. |
| `NEVER_DELIVERED` | Nothing has reached the endpoint since the process started. Check the endpoint URL in the provider's dashboard, and that it is subscribed to the events this platform acts on. |
| `ALL_REFUSED` | Everything sent has been refused. The panel names the dominant refusal code and the remedy for that code specifically. |
| `SOME_REFUSED` | A mix. A public URL attracts probes, so a few signature refusals beside a working rail are expected. |
| `SECRET_MALFORMED` | The configured secret is quoted, padded or not a signing secret at all. Decided before the deliveries, because it explains them. |
| `NOT_CONFIGURED` | The rail is not keyed. Both variables are needed; neither works alone. |

**Three refusals are commonly mistaken for each other.** `STRIPE_SIGNATURE_INVALID`
is a wrong secret or a body altered in transit. `STRIPE_SIGNATURE_STALE` is
almost always the host clock, not the secret — check time synchronisation
before touching anything in the dashboard. `STRIPE_TEST_EVENT` is a test-mode
delivery to a deployment running as production, which is refused **by design**:
the rail is working, and the test has to be run in live mode with a real card.

**The tally resets on restart.** The deploy timer rebuilds the container, so a
zeroed tally after a deploy means "since the last one", not "never". The
verdict says so; do not read it as health.

**Before a deploy**, `./deploy/env-check.sh` reads the file and reports a
signing secret that is quoted, padded, truncated or missing its `whsec_`
prefix. Those are the two mistakes no other check can see: the API key pasted
into `STRIPE_WEBHOOK_SECRET`, and a value that carried its quotes into the
environment. Neither is visible at boot, because both leave a secret that is
present and well-formed.

---

## Bringing the public sandbox up

The sandbox is a **second deployment of the same image on a second hostname**,
with the seeded demonstration tenancy switched on and the AI on its local
engines. It exists separately because `DEMO_TENANCY_ENABLED` opens an anonymous
way into a tenancy, and that is wrong beside real customer records — which is
also why the live site's `/demo` page says nothing about a sandbox until there
is one to point at.

### 1. The DNS record

One record, pointing at the same address the live domain already points at.

```
Type   Name    Value                     TTL
A      demo    <this host's IPv4>        300
AAAA   demo    <this host's IPv6>        300     (only if the host has one)
```

`demo` is the convention and what `demo-up.sh` defaults to; any hostname works
as long as `CONSTRUX_DEMO_DOMAIN` matches the record. Find the host's addresses
with:

```sh
curl -s ifconfig.me          # IPv4
curl -s -6 ifconfig.co       # IPv6, if any
```

Let it propagate before the next step. Caddy cannot be issued a certificate for
a name that does not yet resolve to this host, and the issuance is rate-limited
by the authority, so a premature run is worth avoiding rather than retrying.

```sh
dig +short demo.example.com   # must return the host's address
```

### 2. The sandbox's own environment

```sh
cd /srv/construx/app
cp .env.example .env.demo
printf 'GATEWAY_JWT_SECRET=%s\n' "$(openssl rand -hex 32)" >> .env.demo
```

**Its own secret, never the live one.** A session minted for a fictional
sandbox identity would otherwise verify against the live platform — an
authentication bypass assembled out of two individually correct deployments.
`demo-up.sh` refuses to continue if the two match, and refuses the published
development default as well.

Nothing else in `.env.demo` needs editing. `compose.demo.yaml` hard-sets the
sandbox's paths, its own `PUBLIC_BASE_URL`, and cuts every outbound rail —
object store, SMTP, Stripe, Koda — because the convenient thing to copy is the
live `.env`, and a sandbox shipping its journal snapshots into the live backup
bucket would overwrite the backups of the real record with a fictional one.

### 3. One command

```sh
CONSTRUX_DEMO_DOMAIN=demo.example.com sh deploy/demo-up.sh
```

It checks the secrets, builds and starts the stack, waits for `/readyz` on the
loopback port, writes the gateway's site block into `deploy/conf.d/`, validates
the configuration, reloads the gateway, waits for `https://<demo domain>/readyz`,
then sets `DEMONSTRATION_URL` in `.env` and restarts the live stack so its
`/demo` page links to the sandbox. It takes a backup of `.env` before editing
it, and every step is idempotent — running it again rebuilds and re-checks
rather than creating a second anything.

### If the front door does not answer

The script exits 3 and says so. The container is healthy on its own port by
that point, so it is the name or the certificate:

```sh
dig +short demo.example.com          # does it resolve to this host?
docker logs -f construx-gateway      # watch the certificate being obtained
curl -s http://127.0.0.1:8091/readyz # the sandbox itself, bypassing the gateway
```

### Taking it down

```sh
rm deploy/conf.d/demo.caddy
docker exec construx-gateway caddy reload --config /etc/caddy/Caddyfile
docker compose -f deploy/compose.demo.yaml --env-file .env.demo down
```

Then clear `DEMONSTRATION_URL` from `.env` and restart the live stack. The
`/demo` page goes back to offering the guided session and the trial, and stops
mentioning a sandbox — which is the correct page when there is not one.

### Why it is not on the autodeploy timer

`autodeploy.sh` tracks one branch and rebuilds one stack. The sandbox is a
separate deployment with its own env file and its own secret, and folding it
into the timer would mean the timer holding both — so a bad deploy could take
out the sandbox and the live platform together. Re-run `demo-up.sh` when the
sandbox should catch up; it rebuilds from the current checkout.

## What this deployment does not have

Stated so it is not mistaken for an omission somebody can fix with a flag.

- **No horizontal scale.** One process extends the chain at a time, whether the
  record is in the journal alone or shipped to Postgres as well: two processes
  would each hold a different in-memory record. The ledger store makes the
  record recoverable off the box and a new host able to come up from it; it
  does not make two hosts able to write at once. The database's chain trigger
  is what catches the second writer, by refusing it.
- **No automatic failover.** A new host comes up from Postgres in `primary`
  mode (see *The ledger store*), but somebody starts it, and the ACU wallet
  file still has to be copied from the old volume.
- **Point-in-time recovery is the ship lag, not the backup interval, once the
  store is on.** Without it, recovery granularity is the off-host backup
  interval (`BACKUP_INTERVAL_MINUTES`, default six hours) — and with no object
  store configured, however often the files are copied by hand.
- **No log shipping or metrics store.** The process writes structured JSON to
  stdout and exposes counters; an OTLP collector receives them only where
  `OTEL_EXPORTER_OTLP_ENDPOINT` is set, and the last 5,000 request logs are all
  the process keeps. Alerting exists — eight watch rules, told to the operators
  through the outbox and, where `OPS_ALERT_WEBHOOK_URL` is set, posted as JSON
  to a channel that is not the mail relay being watched. The monitor *outside*
  this process is still yours to run: the platform sends a heartbeat to
  `OPS_HEARTBEAT_URL` and answers `/readyz`, and a service you point at both
  is what notices a dead process (see *The external monitor*).
- **No CDN.** The frontend is served by the backend from one origin.

None of these are hard to add, and none of them are claimed.
