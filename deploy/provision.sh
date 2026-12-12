#!/usr/bin/env bash
# Stand a CONSTRUX host up from nothing, or bring one back to the documented
# shape. Idempotent: run it again and it changes only what is missing.
#
#   sudo ./deploy/provision.sh --repo <git url> --front gateway \
#        --domain example.com --email ops@example.com [--postgres]
#
# This is the infrastructure as code for the deployment that exists: one host,
# Docker Compose, a systemd timer that pulls (docs/RUNBOOK.md, *Automatic
# deploy*). Every step below was a paragraph of the runbook somebody followed by
# hand; here it is a step that either happens or says why not.
#
# What it does, in order:
#   1. checks it is root on Debian or Ubuntu
#   2. installs Docker Engine and the compose plugin from Docker's own
#      repository, plus git, curl and openssl (skipped with --skip-install)
#   3. lays out /srv/construx/{app,backups}
#   4. clones the repository on the tracked branch, if there is no checkout
#   5. writes .env from .env.example IF THERE IS NONE, mode 600, with the
#      secrets a new deployment generates for itself; an existing .env is never
#      touched beyond the front-door and database switches this run asks for
#   6. creates the proxy network (edge) or opens 80 and 443 (gateway)
#   7. installs and starts the deploy timer (skipped with --no-systemd)
#   8. starts the platform the way autodeploy will, and waits for it
#   9. runs env-check.sh and prints what only a person can supply
#
# What it does not do: buy the server, point DNS at it, or invent the settings
# that are somebody's decision — the mail server, the public address, the
# off-host backup bucket. Step 9 lists them.
#
# Two knobs for an operator: CONSTRUX_COMPOSE_EXTRA names further compose files
# to start with (space separated), and CONSTRUX_UP_FLAGS replaces `--build` on
# the first start (`--no-build` for an image built elsewhere).
#
# A host replacing an existing deployment must have that deployment's .env
# restored BEFORE this runs. The signing key and the evidence key it would
# otherwise generate are new keys: every signature already witnessed and every
# file already encrypted belongs to the old ones.

set -euo pipefail

ROOT="${CONSTRUX_ROOT:-/srv/construx}"
APP="$ROOT/app"
BACKUPS="$ROOT/backups"
BRANCH="${CONSTRUX_DEPLOY_BRANCH:-claude/ai-agent-construction-os-999410}"
REPO=""
FRONT=""
DOMAIN=""
EMAIL=""
WITH_POSTGRES=0
SKIP_INSTALL=0
NO_SYSTEMD=0
NO_START=0

say() { printf '%s\n' "› $*"; }
done_() { printf '%s\n' "  ✓ $*"; }
skip() { printf '%s\n' "  · $*"; }
die() { printf '%s\n' "✗ $*" >&2; exit 1; }

usage() {
  sed -n '2,8p' "$0" | sed 's/^# \{0,1\}//'
  echo
  echo "  --repo URL         where to clone from, when there is no checkout yet"
  echo "  --branch NAME      the tracked branch (default $BRANCH)"
  echo "  --front edge|gateway"
  echo "                     edge: join a reverse proxy the host already runs"
  echo "                     gateway: run this deployment's own TLS gateway (a fresh host)"
  echo "  --domain APEX      the apex domain the gateway serves (gateway only)"
  echo "  --email ADDRESS    where certificate expiry warnings go (gateway only)"
  echo "  --postgres         run the ledger's database on this host too (mirror mode)"
  echo "  --skip-install     do not install packages"
  echo "  --no-systemd       do not install the deploy timer"
  echo "  --no-start         do not start the platform"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --repo) REPO="${2:?}"; shift 2 ;;
    --branch) BRANCH="${2:?}"; shift 2 ;;
    --front) FRONT="${2:?}"; shift 2 ;;
    --domain) DOMAIN="${2:?}"; shift 2 ;;
    --email) EMAIL="${2:?}"; shift 2 ;;
    --postgres) WITH_POSTGRES=1; shift ;;
    --skip-install) SKIP_INSTALL=1; shift ;;
    --no-systemd) NO_SYSTEMD=1; shift ;;
    --no-start) NO_START=1; shift ;;
    -h|--help) usage; exit 0 ;;
    *) usage; die "unknown option $1" ;;
  esac
done

case "$FRONT" in
  edge|gateway|'') ;;
  *) die "--front is edge or gateway" ;;
esac
if [[ "$FRONT" == "gateway" ]]; then
  [[ -n "$DOMAIN" ]] || die "--front gateway needs --domain: the gateway will not start without the domain it serves"
  [[ "$DOMAIN" != www.* ]] || die "--domain is the apex, without www. — the gateway serves www. itself, and www.www. would fail certificate issuance"
fi

# ------------------------------------------------------------------ 1. the host
say "1. the host"
[[ "$(id -u)" -eq 0 ]] || die "run as root: it installs packages, writes /etc/systemd and owns $ROOT"
. /etc/os-release 2>/dev/null || die "no /etc/os-release — this supports Debian and Ubuntu"
case "${ID:-}" in
  debian|ubuntu) done_ "$PRETTY_NAME" ;;
  *) die "this supports Debian and Ubuntu, not ${ID:-unknown}" ;;
esac

# ---------------------------------------------------------------- 2. packages
say "2. packages"
if [[ "$SKIP_INSTALL" == "1" ]]; then
  skip "skipped (--skip-install)"
else
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq
  apt-get install -y -qq ca-certificates curl git openssl > /dev/null
  if docker compose version > /dev/null 2>&1; then
    done_ "Docker and the compose plugin are already installed"
  else
    # Docker's own repository, signed by its own key: the distribution's
    # docker.io lags, and compose v2 — which every file in deploy/ is written
    # for — is not in it on every release.
    install -m 0755 -d /etc/apt/keyrings
    curl -fsSL "https://download.docker.com/linux/$ID/gpg" -o /etc/apt/keyrings/docker.asc
    chmod a+r /etc/apt/keyrings/docker.asc
    echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/$ID ${VERSION_CODENAME:?} stable" \
      > /etc/apt/sources.list.d/docker.list
    apt-get update -qq
    apt-get install -y -qq docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin > /dev/null
    systemctl enable --now docker > /dev/null 2>&1 || true
    done_ "Docker $(docker --version | sed 's/Docker version //; s/,.*//') and $(docker compose version --short)"
  fi
fi
for tool in docker git openssl curl; do
  command -v "$tool" > /dev/null || die "$tool is not installed"
done
docker compose version > /dev/null 2>&1 || die "the docker compose plugin is not installed"

# ------------------------------------------------------------------- 3. layout
say "3. layout"
mkdir -p "$ROOT" "$BACKUPS"
chmod 700 "$BACKUPS"
done_ "$ROOT, with backups readable by root only"

# ------------------------------------------------------------------ 4. checkout
say "4. checkout"
if [[ -d "$APP/.git" ]]; then
  # autodeploy owns updates from here: it fast-forwards, backs up first and
  # rolls back a build that never became ready. Pulling here would skip all three.
  skip "$APP is already a checkout on $(git -C "$APP" rev-parse --abbrev-ref HEAD) — autodeploy keeps it current"
else
  [[ -n "$REPO" ]] || die "no checkout at $APP and no --repo to clone it from"
  [[ ! -e "$APP" ]] || die "$APP exists and is not a checkout — move it aside first, nothing here overwrites it"
  git clone --quiet --branch "$BRANCH" "$REPO" "$APP"
  done_ "cloned $BRANCH into $APP"
fi
cd "$APP"

# --------------------------------------------------------------------- 5. .env
say "5. .env"
# Set KEY to VALUE where the file has KEY blank or absent; never where it has one.
# awk rather than sed: a PEM or a password can hold any character sed treats specially.
set_if_blank() {
  local key="$1" value="$2"
  if grep -qE "^[[:space:]]*${key}[[:space:]]*=[[:space:]]*[^[:space:]#]" .env; then
    return 1
  fi
  if grep -qE "^[[:space:]]*${key}[[:space:]]*=" .env; then
    VALUE="$value" awk -v key="$key" 'BEGIN { done = 0 } {
      if (!done && $0 ~ "^[[:space:]]*" key "[[:space:]]*=") { print key "=" ENVIRON["VALUE"]; done = 1 } else print
    }' .env > .env.provision && cat .env.provision > .env && rm -f .env.provision
  else
    printf '%s=%s\n' "$key" "$value" >> .env
  fi
  return 0
}
# Set KEY to VALUE whatever it holds — only for the switches this run was asked for.
set_value() {
  local key="$1" value="$2"
  if grep -qE "^[[:space:]]*${key}[[:space:]]*=" .env; then
    VALUE="$value" awk -v key="$key" 'BEGIN { done = 0 } {
      if (!done && $0 ~ "^[[:space:]]*" key "[[:space:]]*=") { print key "=" ENVIRON["VALUE"]; done = 1 } else print
    }' .env > .env.provision && cat .env.provision > .env && rm -f .env.provision
  else
    printf '%s=%s\n' "$key" "$value" >> .env
  fi
}

NEW_ENV=0
if [[ -f .env ]]; then
  skip ".env exists and is kept — nothing in it is regenerated"
else
  umask 077
  cp .env.example .env
  chmod 600 .env
  NEW_ENV=1
  done_ "written from .env.example, readable by root only"
fi

if [[ "$NEW_ENV" == "1" ]]; then
  # The secrets a new deployment makes for itself. Each is random, has no
  # meaning outside this deployment, and is the reason the warning at the top
  # of this file exists.
  set_value NODE_ENV production
  # The paths compose fixes inside the container, written here too so this file
  # and env-check.sh describe the deployment compose actually starts.
  set_if_blank LEDGER_JOURNAL_PATH /data/ledger.jsonl > /dev/null || true
  set_if_blank EVIDENCE_STORE_PATH /data/evidence > /dev/null || true
  set_if_blank GATEWAY_JWT_SECRET "$(openssl rand -hex 32)" && done_ "GATEWAY_JWT_SECRET generated"
  set_if_blank EVIDENCE_MASTER_KEY "$(openssl rand -hex 32)" && done_ "EVIDENCE_MASTER_KEY generated — copy it off this host now: without it no encrypted file can ever be read again"
  # PKCS8 Ed25519 on one line, literal \n between lines, which config.ts expands.
  SIGNING_PEM="$(openssl genpkey -algorithm ed25519 2>/dev/null | awk 'BEGIN { ORS = "\\n" } { print }')"
  set_if_blank SIGNING_PRIVATE_KEY_PEM "$SIGNING_PEM" && done_ "SIGNING_PRIVATE_KEY_PEM generated — copy it off this host too: every signature is witnessed with it"
  unset SIGNING_PEM
fi

# The seal on executed agreements (signing/pades.ts): a key and a self-signed
# certificate, made once where the .env has neither — filling a blank, never
# replacing one, so a deployment that already seals keeps its certificate (a
# new one would make every fingerprint recipients were given wrong). Replace it
# with a certificate from a trust service to have readers trust it unprompted.
if ! grep -qE "^[[:space:]]*AGREEMENT_SEAL_(KEY|CERT)_PEM[[:space:]]*=[[:space:]]*[^[:space:]#]" .env; then
  SEAL_DIR="$(mktemp -d)"
  if openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 1825 \
      -keyout "$SEAL_DIR/seal.key" -out "$SEAL_DIR/seal.crt" \
      -subj "/CN=${DOMAIN:-$(hostname)} agreement seal" > /dev/null 2>&1; then
    set_if_blank AGREEMENT_SEAL_KEY_PEM "$(awk 'BEGIN { ORS = "\\n" } { print }' "$SEAL_DIR/seal.key")" > /dev/null || true
    set_if_blank AGREEMENT_SEAL_CERT_PEM "$(awk 'BEGIN { ORS = "\\n" } { print }' "$SEAL_DIR/seal.crt")" > /dev/null || true
    done_ "AGREEMENT_SEAL_KEY_PEM and AGREEMENT_SEAL_CERT_PEM generated (self-signed, five years) — executed agreements are sealed; its fingerprint is published at /v1/agreement-seal"
  else
    skip "openssl could not make the agreement seal; executed agreements are not sealed until AGREEMENT_SEAL_*_PEM are set"
  fi
  rm -rf "$SEAL_DIR"
  unset SEAL_DIR
else
  skip "the agreement seal is already configured and is kept"
fi

if [[ -n "$FRONT" ]]; then
  set_value CONSTRUX_FRONT "$FRONT"
  done_ "CONSTRUX_FRONT=$FRONT"
fi
FRONT="$(sed -n 's/^[[:space:]]*CONSTRUX_FRONT[[:space:]]*=[[:space:]]*//p' .env | head -1 | sed 's/[[:space:]]*#.*$//; s/[[:space:]]*$//')"
FRONT="${FRONT:-edge}"
if [[ "$FRONT" == "gateway" ]]; then
  [[ -z "$DOMAIN" ]] || set_value CONSTRUX_DOMAIN "$DOMAIN"
  [[ -z "$EMAIL" ]] || set_value CONSTRUX_TLS_EMAIL "$EMAIL"
  set_if_blank PUBLIC_BASE_URL "https://$DOMAIN" > /dev/null || true
  grep -qE "^[[:space:]]*PUBLIC_BASE_URL[[:space:]]*=[[:space:]]*http://localhost" .env && set_value PUBLIC_BASE_URL "https://$DOMAIN"
  # The platform reads the client address from the gateway in front of it;
  # without trusting it, every request is the gateway's and one abuser rate
  # limits everybody.
  set_if_blank TRUSTED_PROXY_CIDRS "172.16.0.0/12" > /dev/null && done_ "the gateway's network (Docker's bridge range) is trusted for the client address"
  # Believed only from the ranges above: the gateway terminated TLS, and says so.
  set_value TRUST_FORWARDED_PROTO true
fi

if [[ "$WITH_POSTGRES" == "1" ]]; then
  set_value CONSTRUX_POSTGRES on
  set_if_blank POSTGRES_ADMIN_PASSWORD "$(openssl rand -hex 24)" && done_ "POSTGRES_ADMIN_PASSWORD generated"
  set_if_blank POSTGRES_PASSWORD "$(openssl rand -hex 24)" && done_ "POSTGRES_PASSWORD generated"
  MODE="$(sed -n 's/^[[:space:]]*LEDGER_POSTGRES_MODE[[:space:]]*=[[:space:]]*//p' .env | head -1 | sed 's/[[:space:]]*#.*$//; s/[[:space:]]*$//')"
  case "$MODE" in
    mirror|primary) skip "LEDGER_POSTGRES_MODE is already $MODE" ;;
    *) set_value LEDGER_POSTGRES_MODE mirror; done_ "LEDGER_POSTGRES_MODE=mirror — set primary once the Event Store screen says the two agree" ;;
  esac
fi

# ------------------------------------------------------------------ 6. network
say "6. the front door ($FRONT)"
if [[ "$FRONT" == "edge" ]]; then
  EDGE="$(sed -n 's/^[[:space:]]*CONSTRUX_EDGE_NETWORK[[:space:]]*=[[:space:]]*//p' .env | head -1)"
  EDGE="${EDGE:-construx-edge}"
  if docker network inspect "$EDGE" > /dev/null 2>&1; then
    skip "network $EDGE exists"
  else
    docker network create "$EDGE" > /dev/null
    done_ "network $EDGE created — attach the proxy to it: docker network connect $EDGE <proxy-container>"
  fi
else
  if command -v ufw > /dev/null && ufw status 2>/dev/null | grep -q "Status: active"; then
    ufw allow 80/tcp > /dev/null && ufw allow 443/tcp > /dev/null
    done_ "ufw allows 80 and 443 (80 is how the certificate is issued and renewed)"
  else
    skip "no active ufw — make sure 80 and 443 reach this host"
  fi
fi

# ------------------------------------------------------------------- 7. timer
say "7. the deploy timer"
if [[ "$NO_SYSTEMD" == "1" ]]; then
  skip "skipped (--no-systemd)"
elif [[ ! -d /run/systemd/system ]]; then
  skip "this host does not run systemd — deploy by running deploy/autodeploy.sh"
else
  install -m 0644 deploy/construx-deploy.service /etc/systemd/system/construx-deploy.service
  install -m 0644 deploy/construx-deploy.timer /etc/systemd/system/construx-deploy.timer
  # The deploy script runs as root from a root-owned copy outside the checkout,
  # so a push changes what is deployed and never what deploys it. Running this
  # again is how a newer script in the checkout is adopted.
  install -D -m 0755 -o root -g root deploy/autodeploy.sh /usr/local/lib/construx/autodeploy.sh
  mkdir -p /etc/systemd/system/construx-deploy.service.d
  printf '[Service]\nExecStart=\nExecStart=/usr/local/lib/construx/autodeploy.sh\n' > /etc/systemd/system/construx-deploy.service.d/zz-installed.conf
  if [[ "$APP" != "/srv/construx/app" || "$BRANCH" != "claude/ai-agent-construction-os-999410" ]]; then
    printf '[Service]\nEnvironment=CONSTRUX_APP_DIR=%s\nEnvironment=CONSTRUX_DEPLOY_BRANCH=%s\nEnvironment=CONSTRUX_BACKUP_DIR=%s\nWorkingDirectory=%s\n' \
      "$APP" "$BRANCH" "$BACKUPS" "$APP" > /etc/systemd/system/construx-deploy.service.d/provision.conf
  fi
  systemctl daemon-reload
  systemctl enable --now construx-deploy.timer > /dev/null 2>&1
  done_ "construx-deploy.timer enabled — journalctl -t construx-deploy -f to watch a deploy"
fi

# ------------------------------------------------------------------- 8. start
say "8. first start"
COMPOSE=(docker compose -f deploy/compose.yaml)
if [[ "$FRONT" == "gateway" ]]; then COMPOSE+=(-f deploy/compose.gateway.yaml); else COMPOSE+=(-f deploy/compose.edge.yaml); fi
if grep -qE "^[[:space:]]*CONSTRUX_POSTGRES[[:space:]]*=[[:space:]]*(on|true|1)" .env; then COMPOSE+=(-f deploy/compose.postgres.yaml); fi
for extra in ${CONSTRUX_COMPOSE_EXTRA:-}; do COMPOSE+=(-f "$extra"); done
COMPOSE+=(--env-file .env)
if [[ "$NO_START" == "1" ]]; then
  skip "skipped (--no-start): ${COMPOSE[*]} up -d --build"
else
  # The timer would do nothing yet — the checkout is already at the branch head —
  # so the first start is this one, with the same files autodeploy uses.
  BUILD_COMMIT="$(git rev-parse HEAD)" "${COMPOSE[@]}" up -d ${CONSTRUX_UP_FLAGS:---build} > /dev/null
  ready=0
  for _ in $(seq 1 90); do
    if docker exec construx node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/readyz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" > /dev/null 2>&1; then
      ready=1; break
    fi
    sleep 2
  done
  [[ "$ready" == "1" ]] || { docker logs --tail 40 construx 2>&1 | sed 's/^/    /'; die "the platform did not become ready — the log is above"; }
  done_ "the platform is ready on $(git rev-parse --short HEAD)"
fi

# --------------------------------------------------------------- 9. the rest
say "9. what only a person can supply"
bash deploy/env-check.sh .env || true
echo
echo "Then: point DNS at this host, watch journalctl -t construx-deploy, and keep a"
echo "copy of .env somewhere that is not this host."
