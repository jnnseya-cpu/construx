import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';

/**
 * The deployment topology, held to the properties that make it safe.
 *
 * `docker compose config` is what proves these files parse and merge, and it
 * has been run against all four combinations. It cannot run in `npm test` —
 * there is no Docker in every environment that runs the suite — so what is
 * enforced here is the layer above syntax: the handful of decisions that, if
 * quietly reversed, produce a deployment that starts perfectly and is wrong.
 *
 * Every assertion below corresponds to a specific way a real deployment gets
 * hurt, and each one names it. This is the same discipline as `runbook.test.ts`:
 * a claim nobody checks is a claim that drifts.
 */

const DEPLOY = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'deploy');
const read = (name: string): string => readFileSync(join(DEPLOY, name), 'utf8');

const base = read('compose.yaml');
const telemetry = read('compose.telemetry.yaml');
const gateway = read('compose.gateway.yaml');
const edge = read('compose.edge.yaml');
const postgres = read('compose.postgres.yaml');
const autodeploy = read('autodeploy.sh');
const envCheck = read('env-check.sh');
const schema = read('postgres/schema.sql');
const provision = read('provision.sh');
const caddyfile = read('Caddyfile');
const collector = read('otel-collector.yaml');

describe('every overlay is an overlay', () => {
  for (const [name, file] of [['telemetry', telemetry], ['gateway', gateway], ['edge', edge], ['postgres', postgres]] as const) {
    it(`${name} declares the same compose project as the base, so both describe one deployment`, () => {
      // A `name:` that differs makes compose treat the overlay as a second
      // project: `docker compose down` from one file then leaves the other
      // half of the deployment running, and the runbook's `docker exec
      // construx …` reaches a container nobody meant.
      assert.match(file, /^name: construx$/m, `${name} does not name the construx project`);
    });
  }
});

describe('the record survives the container', () => {
  it('keeps the journal on a named volume, never in the container’s writable layer', () => {
    // The failure the whole journal exists to prevent, reintroduced by the
    // orchestration: a container that is writable and ephemeral.
    assert.match(base, /volumes:\s*\n\s*- ledger:\/data/);
    assert.match(base, /LEDGER_JOURNAL_PATH: \/data\/ledger\.jsonl/);
  });

  it('keeps evidence and site media on the same volume as the journal', () => {
    // Both were bugs once. Evidence unset means the platform records hashes
    // and holds no files; site media unset writes uploads into the image's own
    // layer, where they survive exactly until the next deploy.
    assert.match(base, /EVIDENCE_STORE_PATH: \/data\/evidence/);
    assert.match(base, /SITE_MEDIA_PATH: \$\{SITE_MEDIA_PATH:-\/data\/site-media\}/);
  });

  it('never turns fsync off, which would acknowledge an event that has not reached the disk', () => {
    assert.match(base, /LEDGER_JOURNAL_FSYNC: 'true'/);
  });
});

describe('nothing is exposed that does not have to be', () => {
  it('binds the base file’s published port to loopback', () => {
    // Docker writes its own iptables rules, evaluated before ufw's. A bare
    // '8080:8080' reaches the internet on a host whose firewall allows only 80
    // and 443, serving the console over plain http beside the https one.
    assert.match(base, /- '127\.0\.0\.1:\$\{CONSTRUX_HOST_PORT:-8080\}:8080'/);
  });

  it('publishes nothing at all once the gateway owns the front door', () => {
    // `!reset []` rather than an override: compose merges list keys by
    // concatenation, so `ports: []` in an overlay leaves the base file's entry
    // in place and the platform stays reachable beside the gateway.
    assert.match(gateway, /ports: !reset \[\]/);
    assert.match(gateway, /expose:\s*\n\s*- '8080'/);
  });

  it('gives the collector no published port', () => {
    // An OTLP endpoint on the internet is one anybody can write metrics into,
    // and metrics somebody else wrote are worse than none: they are wrong and
    // they look right.
    const service = telemetry.slice(telemetry.indexOf('otel-collector:'));
    assert.ok(!/^\s+ports:/m.test(service), 'the collector publishes a port to the host');
  });

  it('opens only 80 and 443 on the gateway, and says why 80 is there', () => {
    assert.match(gateway, /- '80:80'/);
    assert.match(gateway, /- '443:443'/);
    // 80 is not a courtesy redirect: it is how the certificate is issued and
    // renewed, and closing it breaks renewal ninety days later.
    assert.match(gateway, /how the certificate is issued and renewed/);
  });
});

describe('the settings a deployment cannot be allowed to forget', () => {
  it('refuses to start without a signing secret', () => {
    // `:?` rather than a default. A default here is a platform that starts and
    // signs tokens anybody can forge.
    assert.match(base, /GATEWAY_JWT_SECRET: \$\{GATEWAY_JWT_SECRET:\?[^}]+\}/);
  });

  it('refuses to start the gateway without a domain', () => {
    // Without one Caddy serves a self-signed certificate every browser
    // refuses, which reads to everybody as an outage rather than as a missing
    // setting.
    assert.match(gateway, /CONSTRUX_DOMAIN: \$\{CONSTRUX_DOMAIN:\?[^}]+\}/);
  });

  it('passes the whole env file through rather than enumerating settings', () => {
    // This was a real defect: a dozen variables were listed and the other
    // thirty-eight were silently ignored in the only environment that runs in
    // production.
    assert.match(base, /env_file:\s*\n\s*- \.\.\/\.env/);
  });
});

describe('the gateway hands the platform what it needs to be correct', () => {
  it('forwards the real client address, without which one abuser rate-limits everybody', () => {
    for (const header of ['X-Forwarded-For', 'X-Forwarded-Proto', 'X-Real-IP']) {
      assert.ok(caddyfile.includes(header), `the gateway does not forward ${header}`);
    }
  });

  it('reaches the platform by container name, not by address', () => {
    // A container's address changes on every recreate, and a deploy that
    // silently 502s afterwards is the failure this avoids.
    assert.match(caddyfile, /reverse_proxy construx:8080/);
  });

  it('waits long enough for a journal replay before giving up on a request', () => {
    assert.match(caddyfile, /response_header_timeout \d+s/);
  });

  it('does not advertise its own version', () => {
    assert.match(caddyfile, /-Server/);
  });
});

describe('the collector is a pipe, and a bounded one', () => {
  it('accepts only the protocol the platform actually ships', () => {
    // The platform ships JSON over HTTP. A gRPC listener nothing sends to is a
    // listener nobody watches.
    assert.match(collector, /http:\s*\n\s*# [^\n]*\n\s*# [^\n]*\n\s*endpoint: 0\.0\.0\.0:4318/);
    assert.ok(!/grpc:/.test(collector), 'the collector opens a protocol nothing uses');
  });

  it('bounds its own memory, so it does not become the reason the host is unhealthy', () => {
    // A collector that OOMs during an incident takes the record of the
    // incident with it.
    assert.match(collector, /memory_limiter:/);
    assert.match(collector, /limit_mib: \d+/);
  });

  it('rotates what it writes, because it shares a disk with the journal', () => {
    assert.match(collector, /rotation:\s*\n\s*max_megabytes: \d+/);
  });

  it('is pinned to a version rather than following latest', () => {
    // A config schema that changes under a deployment nobody touched, first
    // noticed on the morning of an incident.
    assert.match(telemetry, /image: otel\/opentelemetry-collector-contrib:\d+\.\d+\.\d+/);
    assert.ok(!/image:[^\n]*:latest/.test(telemetry), 'the collector follows a moving tag');
  });

  it('points the platform at the collector by service name', () => {
    // The names the platform reads (`config.ts`), not names nothing reads.
    assert.match(telemetry, /OTEL_EXPORTER_OTLP_ENDPOINT: http:\/\/otel-collector:4318/);
    assert.doesNotMatch(telemetry, /OPS_OTLP_/);
  });
});

describe('the two front-door overlays are alternatives, and say so', () => {
  it('warns that the gateway and the edge overlay cannot both be used', () => {
    // Two things cannot own 443. Without the warning the failure is a
    // container that will not start, discovered on the day of a deploy.
    assert.match(gateway, /never both|or `?compose\.edge/i);
  });
});

describe('the database on the same host', () => {
  /** One service's block, up to the next service at the same indent. */
  const service = (name: string): string => new RegExp(`\n  ${name}:\n((?: {4}.*\n|\n)*)`).exec(postgres)?.[1] ?? '';

  it('is never published, and sits on a network with no route out', () => {
    // A database reachable from the internet is one password away from the
    // whole record. Nothing but the platform needs to reach it.
    assert.doesNotMatch(service('postgres'), /\n {4}ports:/, 'the database must publish no port');
    assert.match(postgres, /\nnetworks:\n {2}ledger-db:\n {4}internal: true\n/, 'its network must be internal');
    assert.match(service('postgres'), /networks:\n {6}- ledger-db\n/);
  });

  it('keeps its data on a named volume', () => {
    assert.match(service('postgres'), /- ledger-db:\/var\/lib\/postgresql\/data/);
    assert.match(postgres, /\nvolumes:\n {2}ledger-db:\n/);
  });

  it('connects the platform as its own role, never as the superuser, and keeps the superuser’s password away from it', () => {
    // Row-level security does not apply to a superuser. The platform connecting
    // as one would see every tenancy, and holding its password would let a
    // compromised process do so.
    const platform = service('construx');
    assert.match(platform, /POSTGRES_USER: construx_app\n/);
    assert.match(platform, /POSTGRES_ADMIN_PASSWORD: ''\n/, 'the superuser password must be blanked for the platform');
  });

  it('applies the schema on every up, and the platform waits for it', () => {
    assert.match(service('postgres-schema'), /\.\/postgres\/schema\.sql:\/schema\.sql:ro/);
    assert.match(service('construx'), /postgres-schema:\n {8}condition: service_completed_successfully/);
  });

  it('hands the role’s password to psql as a variable on standard input, so a quote cannot end the statement', () => {
    // psql substitutes :'name' in what it reads and not in a -c command; the
    // first version passed it with -c and failed on its first real run.
    const job = service('postgres-schema');
    assert.match(job, /echo "ALTER ROLE construx_app LOGIN PASSWORD :'app_password';" \|/);
    assert.doesNotMatch(job, /-c "ALTER ROLE/);
  });

  it('starts in mirror unless the deployment says otherwise', () => {
    assert.match(service('construx'), /LEDGER_POSTGRES_MODE: \$\{LEDGER_POSTGRES_MODE:-mirror\}/);
  });

  it('is pinned to the major version the schema is verified against', () => {
    assert.match(service('postgres'), /image: postgres:16-alpine\n/);
  });

  it('can be applied twice: every policy is dropped before it is created', () => {
    const policies = [...schema.matchAll(/^CREATE POLICY (\w+) ON (\w+)/gm)];
    assert.ok(policies.length >= 2);
    for (const [, name, table] of policies) {
      assert.match(schema, new RegExp(`DROP POLICY IF EXISTS ${name} ON ${table};\\nCREATE POLICY ${name} ON ${table}`), `${name} is created without being dropped first`);
    }
  });

  it('is switched on by autodeploy only when .env asks, refused when the store is off, dumped with the backup and pruned with it', () => {
    assert.match(autodeploy, /case "\$\(env_value CONSTRUX_POSTGRES\)" in\n {2}on\|true\|1\) WITH_POSTGRES=1 ;;/);
    assert.match(autodeploy, /COMPOSE="\$COMPOSE -f deploy\/compose\.postgres\.yaml"/);
    assert.match(autodeploy, /FAILED: CONSTRUX_POSTGRES=on and LEDGER_POSTGRES_MODE=/);
    assert.match(autodeploy, /pg_dump -U postgres -Fc/);
    assert.match(autodeploy, /"\$BACKUP_DIR"\/postgres-"\$OLD_STAMP"\.dump/);
    // A rollback to a commit from before this file existed must not ask for it.
    assert.match(autodeploy, /if \[ ! -f deploy\/compose\.postgres\.yaml \]; then\n {2}COMPOSE="\$\{COMPOSE% -f deploy\/compose\.postgres\.yaml\}"/);
    assert.match(envCheck, /The database on this host \(CONSTRUX_POSTGRES=on\)/);
  });
});

describe('autodeploy behind either front door', () => {
  it('starts the files the host’s front door needs, and refuses one it does not know', () => {
    assert.match(autodeploy, /''\|edge\) FRONT=edge; COMPOSE="docker compose -f deploy\/compose\.yaml -f deploy\/compose\.edge\.yaml --env-file \.env"/);
    assert.match(autodeploy, /gateway\) COMPOSE="docker compose -f deploy\/compose\.yaml -f deploy\/compose\.gateway\.yaml --env-file \.env"/);
    assert.match(autodeploy, /FAILED: CONSTRUX_FRONT=.* it is edge or gateway/);
  });

  it('asks for readiness inside the container behind the gateway, where no port is published', () => {
    // Under compose.gateway.yaml the platform publishes nothing; polling a
    // local port there would fail every deploy and roll each one back.
    assert.match(gateway, /construx:\n {4}ports: !reset \[\]/);
    assert.match(autodeploy, /if \[ "\$FRONT" = "gateway" \]; then[\s\S]*?docker exec construx node -e "fetch\('http:\/\/127\.0\.0\.1:'/);
  });
});

describe('provisioning a host', () => {
  it('never regenerates a secret in an .env that exists', () => {
    // A new signing key or evidence key on an existing deployment orphans every
    // signature and every encrypted file made under the old one.
    assert.match(provision, /if \[\[ -f \.env \]\]; then\n {2}skip "\.env exists and is kept/);
    const generated = provision.slice(provision.indexOf('if [[ "$NEW_ENV" == "1" ]]; then'));
    for (const key of ['GATEWAY_JWT_SECRET', 'EVIDENCE_MASTER_KEY', 'SIGNING_PRIVATE_KEY_PEM']) {
      assert.match(generated.slice(0, generated.indexOf('\nfi\n')), new RegExp(`set_if_blank ${key} `), `${key} is generated only for a new .env`);
    }
    assert.match(provision, /cp \.env\.example \.env\n {2}chmod 600 \.env/);
  });

  it('makes the agreement seal once where there is none, and keeps one that exists', () => {
    const block = provision.slice(provision.indexOf('# The seal on executed agreements'), provision.indexOf('the agreement seal is already configured and is kept'));
    assert.match(block, /if ! grep -qE "\^\[\[:space:\]\]\*AGREEMENT_SEAL_\(KEY\|CERT\)_PEM/, 'only where neither is set');
    assert.match(block, /openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256/);
    assert.match(block, /set_if_blank AGREEMENT_SEAL_KEY_PEM /);
    assert.match(block, /set_if_blank AGREEMENT_SEAL_CERT_PEM /);
    assert.doesNotMatch(block, /set_value AGREEMENT_SEAL/, 'never replaced');
    assert.match(read('env-check.sh'), /report optional AGREEMENT_SEAL_KEY_PEM/);
  });

  it('starts the same files autodeploy will, so the first start and every later deploy agree', () => {
    assert.match(provision, /COMPOSE\+=\(-f deploy\/compose\.gateway\.yaml\); else COMPOSE\+=\(-f deploy\/compose\.edge\.yaml\)/);
    assert.match(provision, /CONSTRUX_POSTGRES\[\[:space:\]\]\*=\[\[:space:\]\]\*\(on\|true\|1\)" \.env; then COMPOSE\+=\(-f deploy\/compose\.postgres\.yaml\)/);
  });

  it('refuses a www domain and installs Docker only from Docker’s signed repository', () => {
    assert.match(provision, /\[\[ "\$DOMAIN" != www\.\* \]\] \|\| die/);
    assert.match(provision, /signed-by=\/etc\/apt\/keyrings\/docker\.asc\] https:\/\/download\.docker\.com/);
  });

  it('trusts forwarded headers only from the gateway’s network, by the name the platform reads', () => {
    assert.match(provision, /set_if_blank TRUSTED_PROXY_CIDRS "172\.16\.0\.0\/12"/);
    assert.doesNotMatch(provision + read('Caddyfile'), /GATEWAY_TRUSTED_PROXIES/, 'a name nothing reads');
  });
});

