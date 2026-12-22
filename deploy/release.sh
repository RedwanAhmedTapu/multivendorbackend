#!/usr/bin/env bash
# FinixMart VPS release script — runs ON THE VPS, invoked by CI over SSH.
#
#   bash deploy/release.sh <release_dir> [--approve-destructive]
#   bash deploy/release.sh --rollback
#
# Layout under $FINIXMART_ROOT (default /srv/finixmart):
#   <app_key>/releases/<utc-ts>/   immutable release payloads (rsynced by CI)
#   <app_key>/shared/              persistent .env file(s) + uploads/
#   <app_key>/current              symlink -> active release (atomic mv -T)
#   <app_key>/previous             symlink -> last known-good release
#   <app_key>/backups/             pg_dump snapshots taken before migrations
#   <app_key>/deploy.log           append-only deployment log
#
# Config comes from deploy/app.env inside each release. See
# AI_CONTEXT/DEPLOYMENT_CICD.md for the one-time VPS setup.

set -euo pipefail

MODE="deploy"
if [ "${1:-}" = "--rollback" ]; then
  MODE="rollback"
  shift
fi

log_root=""
APP_KEY=""
APP_ROOT=""
CURRENT=""
PREVIOUS=""
LOG=""

log() { printf '[%s] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" | tee -a "${LOG:-/dev/null}"; }
die() { log "FATAL: $*"; exit "${2:-1}"; }

wait_health() {
  local deadline=$(( SECONDS + ${HEALTH_TIMEOUT:-90} )) code
  while [ "$SECONDS" -lt "$deadline" ]; do
    code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 5 \
      "http://127.0.0.1:${PORT}${HEALTH_PATH:-/}" 2>/dev/null || true)"
    case "$code" in
      2*|3*) log "health OK (${code}) on :${PORT}${HEALTH_PATH:-/}"; return 0 ;;
    esac
    sleep 2
  done
  log "health check FAILED on :${PORT}${HEALTH_PATH:-/}"
  return 1
}

flip_to() { # flip_to <release_dir>
  ln -sfn "$1" "$APP_ROOT/current.tmp.$$"
  mv -T "$APP_ROOT/current.tmp.$$" "$CURRENT"
  log "current -> $1"
}

start_pm2() { # start_pm2 <release_dir>
  pm2 delete "$APP_NAME" >/dev/null 2>&1 || true
  pm2 start "$1/deploy/ecosystem.config.cjs" --only "$APP_NAME"
  pm2 save >/dev/null 2>&1 || true
}

# ---------------------------------------------------------------- rollback --
if [ "$MODE" = "rollback" ]; then
  : "${FINIXMART_ROOT:=/srv/finixmart}"
  # APP_KEY must be discoverable: rollback is per-app via env var or arg.
  APP_KEY="${1:-${APP_KEY:-}}"
  [ -n "$APP_KEY" ] || die "usage: release.sh --rollback <app_key>"
  APP_ROOT="$FINIXMART_ROOT/$APP_KEY"
  CURRENT="$APP_ROOT/current"; PREVIOUS="$APP_ROOT/previous"; LOG="$APP_ROOT/deploy.log"
  mkdir -p "$APP_ROOT"
  TARGET="$(readlink "$PREVIOUS" 2>/dev/null || true)"
  [ -n "$TARGET" ] && [ -d "$TARGET" ] || die "no previous release recorded for $APP_KEY"
  # shellcheck disable=SC1091
  source "$TARGET/deploy/app.env"
  flip_to "$TARGET"
  start_pm2 "$TARGET"
  wait_health || die "rollback target failed health check — manual intervention required" 2
  log "rollback to $TARGET complete"
  exit 0
fi

# ------------------------------------------------------------------ deploy --
RELEASE_DIR="$(cd "${1:?usage: release.sh <release_dir> [--approve-destructive]}" && pwd)"
shift || true
APPROVE_DESTRUCTIVE=0
for a in "$@"; do [ "$a" = "--approve-destructive" ] && APPROVE_DESTRUCTIVE=1; done

APP_ENV="$RELEASE_DIR/deploy/app.env"
[ -f "$APP_ENV" ] || die "missing $APP_ENV in release"
# shellcheck disable=SC1090
source "$APP_ENV"
: "${APP_KEY:?app.env missing APP_KEY}" "${APP_NAME:?}" "${PORT:?}" "${ENV_FILE:?}" "${INSTALL_MODE:?}"
HEALTH_PATH="${HEALTH_PATH:-/}"
HEALTH_TIMEOUT="${HEALTH_TIMEOUT:-90}"
KEEP_RELEASES="${KEEP_RELEASES:-3}"
PRISMA="${PRISMA:-0}"
UPLOADS_DIR="${UPLOADS_DIR:-}"

FINIXMART_ROOT="${FINIXMART_ROOT:-/srv/finixmart}"
APP_ROOT="$FINIXMART_ROOT/$APP_KEY"
SHARED="$APP_ROOT/shared"
RELEASES="$APP_ROOT/releases"
BACKUPS="$APP_ROOT/backups"
CURRENT="$APP_ROOT/current"
PREVIOUS="$APP_ROOT/previous"
LOG="$APP_ROOT/deploy.log"
mkdir -p "$RELEASES" "$SHARED" "$BACKUPS"

log "=== deploy $APP_NAME release=$RELEASE_DIR ==="

# 1. Persistent environment — release never carries secrets.
ENV_SRC="$SHARED/$ENV_FILE"
[ -f "$ENV_SRC" ] || die "shared env missing: $ENV_SRC — provision once on VPS (see AI_CONTEXT/DEPLOYMENT_CICD.md)" 2
rm -f "$RELEASE_DIR/$ENV_FILE"
ln -sfn "$ENV_SRC" "$RELEASE_DIR/$ENV_FILE"
log "env linked: $ENV_FILE -> $ENV_SRC"

if [ -n "$UPLOADS_DIR" ]; then
  mkdir -p "$SHARED/uploads"
  rm -f "$RELEASE_DIR/$UPLOADS_DIR"
  ln -sfn "$SHARED/uploads" "$RELEASE_DIR/$UPLOADS_DIR"
  log "uploads linked: $UPLOADS_DIR -> shared/uploads"
fi

# 2. Dependencies.
cd "$RELEASE_DIR"
log "npm ci (mode=$INSTALL_MODE)"
if [ "$INSTALL_MODE" = "full" ]; then
  npm ci --no-audit --no-fund
else
  npm ci --omit=dev --no-audit --no-fund
fi

# 3. Prisma migrations — backup first; destructive changes need approval.
if [ "$PRISMA" = "1" ]; then
  # Extract connection URLs without sourcing the env file — values may contain
  # spaces/quotes that break `set -a; . env`. dotenv itself handles them fine.
  env_val() { # env_val <KEY> — first matching KEY= line, unquoted, CR stripped
    grep -E "^${1}=" "$ENV_SRC" | head -1 | cut -d= -f2- | tr -d '\r' \
      | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' \
            -e 's/^"\(.*\)"$/\1/' -e "s/^'\(.*\)'$/\1/"
  }
  MIGRATE_URL="$(env_val DIRECT_URL)"
  [ -n "$MIGRATE_URL" ] || MIGRATE_URL="$(env_val DATABASE_URL)"
  [ -n "$MIGRATE_URL" ] || die "DATABASE_URL/DIRECT_URL not set in $ENV_SRC" 2

  STATUS="$(npx prisma migrate status --schema prisma/schema.prisma 2>&1 || true)"

  # Fail-safe gate: only three outcomes are acceptable —
  #   1. explicitly "up to date"            -> nothing to do
  #   2. recognized pending-migration list  -> backup + gated deploy
  #   anything else (drift, failed migration, DB unreachable, format change)
  #   -> ABORT. Never silently skip migrations.
  if printf '%s\n' "$STATUS" | grep -qi "database schema is up to date"; then
    log "no pending migrations"
  else
    if printf '%s\n' "$STATUS" | grep -qiE "P3009|failed to apply|migration.*failed|failed.*migration"; then
      die "prisma migrate status reports a FAILED migration — resolve manually before deploy" 2
    fi
    if printf '%s\n' "$STATUS" | grep -qiE "missing from the local migrations|not in sync with the local|drift"; then
      die "migration drift detected (database and repo disagree) — resolve manually before deploy" 2
    fi

    PENDING="$(printf '%s\n' "$STATUS" | awk '/have not yet been applied/{f=1;next} f && /^[0-9]/{print $1}')"
    [ -n "$PENDING" ] \
      || die "prisma migrate status is neither up-to-date nor a recognized pending-migration list — refusing to deploy against an unknown schema state" 2

    DESTRUCTIVE=0
    for m in $PENDING; do
      f="prisma/migrations/$m/migration.sql"
      [ -f "$f" ] || die "pending migration $m has no local migration.sql — cannot assess destructiveness" 2
      if grep -iqE 'DROP[[:space:]]+(TABLE|COLUMN)|TRUNCATE|DELETE[[:space:]]+FROM' "$f"; then
        log "DESTRUCTIVE pattern detected in pending migration: $m"
        DESTRUCTIVE=1
      fi
    done

    TS="$(date -u +%Y%m%dT%H%M%SZ)"
    BACKUP="$BACKUPS/predeploy-$TS-$APP_KEY.sql.gz"
    command -v pg_dump >/dev/null 2>&1 \
      || die "pg_dump not installed — cannot take pre-migration backup" 2
    command -v gzip >/dev/null 2>&1 || die "gzip not installed" 2
    log "pending migrations: $(printf '%s' "$PENDING" | tr '\n' ' ')"
    log "backup -> $BACKUP"
    pg_dump "$MIGRATE_URL" 2>/dev/null | gzip > "$BACKUP" \
      || die "pg_dump backup failed — refusing to migrate without backup" 2
    [ -s "$BACKUP" ] || die "backup file empty — refusing to migrate" 2

    if [ "$DESTRUCTIVE" = "1" ] && [ "$APPROVE_DESTRUCTIVE" != "1" ]; then
      die "pending migrations contain destructive SQL. Re-run deploy with --approve-destructive (workflow input) after review. Backup: $BACKUP" 3
    fi

    log "prisma migrate deploy"
    npx prisma migrate deploy --schema prisma/schema.prisma
    # Re-verify: status must now report up-to-date, nothing else is acceptable.
    AFTER="$(npx prisma migrate status --schema prisma/schema.prisma 2>&1 || true)"
    printf '%s\n' "$AFTER" | grep -qi "database schema is up to date" \
      || die "migrations still not clean after deploy — manual intervention required" 2
    log "migrations applied; backup at $BACKUP"
  fi
fi

# 4. Atomic switch.
PREV_TARGET="$(readlink "$CURRENT" 2>/dev/null || true)"
flip_to "$RELEASE_DIR"

# 5. PM2 (delete+start guarantees the new release's code is what runs).
start_pm2 "$RELEASE_DIR"

# 6. Health gate; auto-rollback restores the previous release.
if ! wait_health; then
  if [ -n "$PREV_TARGET" ] && [ -d "$PREV_TARGET" ]; then
    log "ROLLBACK -> $PREV_TARGET"
    flip_to "$PREV_TARGET"
    start_pm2 "$PREV_TARGET"
    wait_health && log "rollback healthy" || log "rollback health ALSO failed — manual intervention required"
  else
    log "ROLLBACK: no previous release — leaving failed release active for debugging"
  fi
  die "deploy failed health check" 1
fi

# 7. Record previous release for future rollbacks.
if [ -n "$PREV_TARGET" ] && [ -d "$PREV_TARGET" ]; then
  ln -sfn "$PREV_TARGET" "$APP_ROOT/previous.tmp.$$"
  mv -T "$APP_ROOT/previous.tmp.$$" "$PREVIOUS"
fi

# 8. Prune old releases (never the live or previous one).
CUR_REAL="$(readlink -f "$CURRENT")"
PREV_REAL="$(readlink -f "$PREVIOUS" 2>/dev/null || echo __none__)"
cd "$RELEASES"
ls -1dt */ 2>/dev/null | tail -n "+$((KEEP_RELEASES + 1))" | while read -r d; do
  real="$(cd "$d" && pwd -P)"
  [ "$real" = "$CUR_REAL" ] && continue
  [ "$real" = "$PREV_REAL" ] && continue
  rm -rf "$d"
  log "pruned old release $d"
done

log "=== deploy $APP_NAME SUCCESS ==="
