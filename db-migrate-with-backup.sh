#!/usr/bin/env bash
# =============================================================================
# db-migrate-with-backup.sh
#
# Backup -> Prisma reset -> Atomic restore -> Fix sequences -> Verify
#
# Hardcoded in this script (edit them in the CONFIG block below if needed):
#   PRISMA_CMD="pnpm prisma"   BACKUP_ROOT=./db_backups   SCHEMA_FILE=prisma/schema.prisma
#
# REQUIRED in the env file (default: .env). If missing, the script stops with an error:
#   DATABASE_URL                  database to back up / reset / restore
#
# OPTIONAL (only when Postgres runs in Docker):
#   DB_MIGRATE_DOCKER_CONTAINER   container name. If set, DB_MIGRATE_INNER_URL becomes REQUIRED
#   DB_MIGRATE_INNER_URL          database URL as seen INSIDE that container
#
# Usage (run from the project root):
#   ./db-migrate-with-backup.sh                       full flow, asks for confirmation
#   ./db-migrate-with-backup.sh --yes                 full flow, no confirmation prompts
#   ./db-migrate-with-backup.sh --backup-only         backups only, database is NOT changed
#   ./db-migrate-with-backup.sh --restore-only [DIR]  restore from newest (or given) backup folder
#   ./db-migrate-with-backup.sh --env-file .env.other use a different env file
# =============================================================================
set -Eeuo pipefail
umask 077   # backup files contain real data: owner-only permissions

ENV_FILE=".env"
ASSUME_YES=0
MODE="full"
RESTORE_DIR_ARG=""

while [ $# -gt 0 ]; do
  case "$1" in
    --yes|-y)       ASSUME_YES=1; shift ;;
    --env-file)     ENV_FILE="${2:-}"; [ -n "$ENV_FILE" ] || { echo "--env-file needs a file name"; exit 1; }; shift 2 ;;
    --backup-only)  MODE="backup"; shift ;;
    --restore-only) MODE="restore"; shift
                    if [ $# -gt 0 ] && [[ "$1" != --* ]]; then RESTORE_DIR_ARG="$1"; shift; fi ;;
    -h|--help)      sed -n '2,25p' "$0"; exit 0 ;;
    *) echo "Unknown option: $1 (use --help)"; exit 1 ;;
  esac
done

# ----------------------------- helpers ---------------------------------------
c_blue=$'\033[1;34m'; c_green=$'\033[1;32m'; c_red=$'\033[1;31m'; c_yellow=$'\033[1;33m'; c_off=$'\033[0m'
step() { echo; echo "${c_blue}==> $*${c_off}"; }
ok()   { echo "${c_green}✔ $*${c_off}"; }
warn() { echo "${c_yellow}! $*${c_off}"; }
die()  { echo "${c_red}✘ $*${c_off}" >&2; exit 1; }

trap 'echo "${c_red}✘ Failed at line $LINENO. Stopped. Backups (if any): ${BACKUP_DIR:-not created yet}. If the reset already ran, the DB is empty: fix the cause, then run --restore-only.${c_off}" >&2' ERR

confirm() {
  [ "$ASSUME_YES" -eq 1 ] && return 0
  local reply
  read -r -p "$1 [y/N] " reply || return 1
  [[ "$reply" =~ ^[Yy]$ ]]
}

# Remove Prisma-only options from a URL (psql/pg_dump reject them) but KEEP libpq options like sslmode
clean_url() {
  local url="$1" base query kept="" pair key
  base="${url%%\?*}"
  if [ "$base" = "$url" ]; then echo "$url"; return; fi
  query="${url#*\?}"
  local IFS='&'
  for pair in $query; do
    key="${pair%%=*}"
    case "$key" in
      schema|connection_limit|pool_timeout|pgbouncer|socket_timeout|statement_cache_size|sslaccept|sslidentity|sslpassword) ;;
      *) kept="${kept:+$kept&}$pair" ;;
    esac
  done
  if [ -n "$kept" ]; then echo "$base?$kept"; else echo "$base"; fi
}

# Run SQL from this machine (matches the pg_dump version)
psql_host() { psql "$DATABASE_URL_CLEAN" -v ON_ERROR_STOP=1 "$@"; }

# Run SQL against the TARGET database for restore (inside Docker if configured)
psql_target() {
  if [ -n "${DB_MIGRATE_DOCKER_CONTAINER:-}" ]; then
    docker exec -i "$DB_MIGRATE_DOCKER_CONTAINER" psql -d "$DB_MIGRATE_INNER_URL" "$@"
  else
    psql "$DATABASE_URL_CLEAN" "$@"
  fi
}

# "table|exact_row_count" for every table in public except Prisma's history table
table_counts() {
  psql_host -At -F '|' -c "
    SELECT table_name,
           (xpath('/row/c/text()', query_to_xml(format('SELECT count(*) AS c FROM %I.%I', table_schema, table_name), false, true, '')))[1]::text::bigint
    FROM information_schema.tables
    WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND table_name <> '_prisma_migrations'
    ORDER BY table_name"
}

# Empties every table (never touches _prisma_migrations). Used only after a FAILED restore.
wipe_all_data() {
  local list
  list="$(psql_host -At -c "SELECT string_agg(format('public.%I', tablename), ', ') FROM pg_tables WHERE schemaname='public' AND tablename <> '_prisma_migrations'")"
  if [ -n "$list" ]; then psql_host -q -c "TRUNCATE TABLE $list RESTART IDENTITY CASCADE"; fi
  return 0
}

# ----------------------------- step 0: preflight -----------------------------
step "Step 0: Preflight checks"

[ -f "$ENV_FILE" ] || die "Env file '$ENV_FILE' not found. Run from the project root or use --env-file."

# Load the env file. 'set -a' exports everything it defines.
set -a
set +u
# shellcheck disable=SC1090
source "$ENV_FILE"
set -u
set +a

# ----------------------------- CONFIG (hardcoded) ----------------------------
# Set here, after the env file is loaded, so the env file cannot change them.
PRISMA_CMD="pnpm prisma"
BACKUP_ROOT="./db_backups"
SCHEMA_FILE="prisma/schema.prisma"

# Every required value must come from the env file. Report ALL missing ones at once.
missing=()
for v in DATABASE_URL; do
  [ -n "${!v:-}" ] || missing+=("$v")
done
if [ -n "${DB_MIGRATE_DOCKER_CONTAINER:-}" ] && [ -z "${DB_MIGRATE_INNER_URL:-}" ]; then
  missing+=("DB_MIGRATE_INNER_URL (required because DB_MIGRATE_DOCKER_CONTAINER is set)")
fi
if [ ${#missing[@]} -gt 0 ]; then
  echo "${c_red}✘ Missing value(s) in $ENV_FILE:${c_off}" >&2
  for m in "${missing[@]}"; do echo "    - $m" >&2; done
  exit 1
fi

[ -f "$SCHEMA_FILE" ] || die "Schema file not found: $SCHEMA_FILE"
for tool in pg_dump pg_restore psql; do
  command -v "$tool" >/dev/null || die "$tool not found. Install the PostgreSQL client tools."
done
if [ -n "${DB_MIGRATE_DOCKER_CONTAINER:-}" ]; then
  command -v docker >/dev/null || die "docker not found"
  docker ps --format '{{.Names}}' | grep -qx "$DB_MIGRATE_DOCKER_CONTAINER" \
    || die "Docker container '$DB_MIGRATE_DOCKER_CONTAINER' is not running"
fi

# Prisma gets the ORIGINAL url (it understands ?schema=, ?connection_limit=, ...).
# psql / pg_dump get a cleaned one (Prisma-only options removed, sslmode etc. kept).
PRISMA_DATABASE_URL="$DATABASE_URL"
DATABASE_URL_CLEAN="$(clean_url "$DATABASE_URL")"

# This script works on the "public" schema only
if [[ "$DATABASE_URL" == *"schema="* ]]; then
  url_schema="${DATABASE_URL#*schema=}"; url_schema="${url_schema%%&*}"
  [ "$url_schema" = "public" ] || die "DATABASE_URL uses schema '$url_schema'. This script supports only the 'public' schema."
fi

url_base="${DATABASE_URL%%\?*}"
DB_NAME="${url_base##*/}"
DB_HOST="${url_base#*@}"; DB_HOST="${DB_HOST%%/*}"
[ -n "$DB_NAME" ] && [ "$DB_NAME" != "$url_base" ] || die "Could not read the database name from DATABASE_URL"

echo "Database : $DB_NAME"
echo "Server   : $DB_HOST"
echo "Restore  : $([ -n "${DB_MIGRATE_DOCKER_CONTAINER:-}" ] && echo "docker exec $DB_MIGRATE_DOCKER_CONTAINER" || echo "direct connection")"

psql_host -At -c "SELECT 1" >/dev/null || die "Cannot connect to the database. Check DATABASE_URL and that Postgres is running."
ok "Connected to database"

# pg_dump must be the same major version as the server, or newer
server_major=$(( $(psql_host -At -c "SHOW server_version_num") / 10000 ))
client_major="$(pg_dump --version | grep -oE '[0-9]+' | head -n1)"
[ "$client_major" -ge "$server_major" ] \
  || die "pg_dump is version $client_major but the server is version $server_major. Install pg_dump >= $server_major."

# Where this run keeps its files
mkdir -p "$BACKUP_ROOT"
if [ "$MODE" = "restore" ]; then
  if [ -n "$RESTORE_DIR_ARG" ]; then
    BACKUP_DIR="${RESTORE_DIR_ARG%/}"
  else
    BACKUP_DIR="$(ls -1dt "$BACKUP_ROOT"/*/ 2>/dev/null | head -n1 || true)"; BACKUP_DIR="${BACKUP_DIR%/}"
  fi
  [ -n "$BACKUP_DIR" ] && [ -d "$BACKUP_DIR" ] || die "No backup folder found"
  echo "Using backup : $BACKUP_DIR"
else
  BACKUP_DIR="$BACKUP_ROOT/$(date +%Y-%m-%d_%H-%M-%S)"
  mkdir -p "$BACKUP_DIR"
  chmod 700 "$BACKUP_DIR"
fi
FULL_DUMP="$BACKUP_DIR/full_backup.dump"
DATA_DUMP="$BACKUP_DIR/data_only.dump"
COUNTS_BEFORE="$BACKUP_DIR/row_counts_before.txt"
KEPT_LIST="$BACKUP_DIR/tables_backed_up.txt"
SKIPPED_LIST="$BACKUP_DIR/tables_skipped_with_data.txt"

# Keep backups out of git (they contain real data)
ignore_entry="${BACKUP_ROOT#./}/"
if [ -f .gitignore ] && ! grep -qxF "$ignore_entry" .gitignore; then
  echo "$ignore_entry" >> .gitignore
fi

if [ "$MODE" != "restore" ]; then
  warn "Make sure every application that uses this database is STOPPED."
  others="$(psql_host -At -c "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid()")"
  if [ "$others" -gt 0 ]; then
    warn "$others other connection(s) are open on '$DB_NAME' (apps, workers, queues?)."
  fi
  confirm "Continue with database '$DB_NAME' on $DB_HOST?" || die "Cancelled."

  # ----------------------------- step 1: full backup --------------------------
  step "Step 1: Full backup (your undo button)"
  pg_dump -Fc -d "$DATABASE_URL_CLEAN" -f "$FULL_DUMP"
  [ -s "$FULL_DUMP" ] || die "Full backup is empty"
  pg_restore -l "$FULL_DUMP" >/dev/null || die "Full backup cannot be read back. Do not continue."
  ok "Saved $FULL_DUMP ($(du -h "$FULL_DUMP" | cut -f1)) and verified it can be read"

  # ----------------------------- step 2: find tables to keep ------------------
  step "Step 2: Find tables that have data AND still exist in the new schema"
  SCHEMA_TABLES="$(grep -oE '@@map\((name: *)?"[^"]+"\)' "$SCHEMA_FILE" | sed -E 's/.*"([^"]+)".*/\1/' | sort -u)"
  [ -n "$SCHEMA_TABLES" ] || die "No @@map tables found in $SCHEMA_FILE"

  : > "$KEPT_LIST"; : > "$SKIPPED_LIST"; : > "$COUNTS_BEFORE"
  while IFS='|' read -r tbl cnt; do
    [ -z "$tbl" ] && continue
    [ "$cnt" -eq 0 ] && continue
    if echo "$SCHEMA_TABLES" | grep -qx "$tbl" || [[ "$tbl" == _* ]]; then
      echo "$tbl" >> "$KEPT_LIST"
      echo "$tbl $cnt" >> "$COUNTS_BEFORE"
      printf '  keep   %-40s %s rows\n' "$tbl" "$cnt"
    else
      echo "$tbl $cnt" >> "$SKIPPED_LIST"
      printf '  %sSKIP   %-40s %s rows (not in new schema)%s\n' "$c_red" "$tbl" "$cnt" "$c_off"
    fi
  done < <(table_counts)

  if [ -s "$SKIPPED_LIST" ]; then
    warn "These tables have data but are NOT in the new schema. Their data will NOT be restored:"
    cat "$SKIPPED_LIST"
    warn "They remain in the full backup: $FULL_DUMP"
    confirm "Continue and lose this data from the database?" || die "Cancelled. Nothing was changed."
  fi

  # ----------------------------- step 3: data-only backup ---------------------
  if [ -s "$KEPT_LIST" ]; then
    step "Step 3: Data-only backup of the tables listed above"
    DUMP_ARGS=()
    while IFS= read -r tbl; do DUMP_ARGS+=(-t "public.\"$tbl\""); done < "$KEPT_LIST"
    pg_dump -Fc --data-only -d "$DATABASE_URL_CLEAN" "${DUMP_ARGS[@]}" -f "$DATA_DUMP"
    [ -s "$DATA_DUMP" ] || die "Data-only backup is empty"
    pg_restore -l "$DATA_DUMP" >/dev/null || die "Data-only backup cannot be read back. Do not continue."
    ok "Saved $DATA_DUMP ($(du -h "$DATA_DUMP" | cut -f1)) and verified it can be read"
  else
    warn "No tables with data. Nothing to restore after the reset."
  fi

  # ----------------------------- step 4: record counts ------------------------
  step "Step 4: Row counts recorded"
  ok "Saved $COUNTS_BEFORE"

  if [ "$MODE" = "backup" ]; then
    ok "Backup finished. The database was NOT changed (--backup-only). Files: $BACKUP_DIR"
    exit 0
  fi

  # ----------------------------- step 5: reset --------------------------------
  step "Step 5: Prisma migrate reset (DESTRUCTIVE: drops all data in '$DB_NAME', rebuilds from prisma/migrations)"
  warn "Your data is saved in: $BACKUP_DIR"
  confirm "Reset database '$DB_NAME' now?" || die "Cancelled. Nothing was changed."
  env DATABASE_URL="$PRISMA_DATABASE_URL" $PRISMA_CMD migrate reset --skip-seed --force
  ok "Database reset: tables are rebuilt and empty"
fi

# ----------------------------- step 6: atomic restore ------------------------
if [ -s "$DATA_DUMP" ]; then
  step "Step 6: Restore data (ALL-OR-NOTHING: one transaction with counter fix and row-count check)"
  [ -s "$COUNTS_BEFORE" ] || die "$COUNTS_BEFORE is missing or empty. Cannot verify the restore."

  # The target must be empty before we start (otherwise: duplicate keys, or the wrong data gets wiped later)
  nonempty="$(table_counts | awk -F'|' '$2 > 0 {print "  " $1 " (" $2 " rows)"}')"
  if [ -n "$nonempty" ]; then
    echo "$nonempty"
    die "The database is NOT empty. Run the Prisma reset first, then --restore-only. Nothing was restored."
  fi

  RAW_SQL="$BACKUP_DIR/.restore_raw.sql"
  RESTORE_SQL="$BACKUP_DIR/.restore.sql"
  rm -f "$RAW_SQL" "$RESTORE_SQL"

  # Convert dump -> plain SQL on this machine (works with any server/client version mix)
  pg_restore --data-only -f "$RAW_SQL" "$DATA_DUMP" || die "pg_restore could not read $DATA_DUMP"

  # Drop lines the target may not understand / that point to sequences of dropped tables
  grep -v -e '^SET transaction_timeout = 0;' -e '^SELECT pg_catalog.setval(' "$RAW_SQL" > "$RESTORE_SQL" || true
  rm -f "$RAW_SQL"
  [ -s "$RESTORE_SQL" ] || die "Generated restore SQL is empty"

  # Append, inside the SAME transaction: (a) counter fix  (b) exact row-count check
  {
    echo "SET search_path = public, pg_catalog;"
    cat <<'EOF'
DO $$ DECLARE r record; BEGIN
  FOR r IN
    SELECT table_name, column_name,
           pg_get_serial_sequence(format('%I.%I', 'public', table_name), column_name) AS seq
    FROM information_schema.columns
    WHERE table_schema = 'public' AND column_default LIKE 'nextval%'
  LOOP
    EXECUTE format(
      'SELECT setval(%L, COALESCE((SELECT MAX(%I) FROM public.%I), 0) + 1, false)',
      r.seq, r.column_name, r.table_name
    );
  END LOOP;
END $$;
EOF
    echo 'DO $$ DECLARE c bigint; BEGIN'
    q="'"
    while read -r tbl expected; do
      [ -z "$tbl" ] && continue
      printf "  SELECT count(*) INTO c FROM public.\"%s\"; IF c <> %s THEN RAISE EXCEPTION ${q}Row count mismatch in %s: expected %s, got %%${q}, c; END IF;\n" \
        "$tbl" "$expected" "$tbl" "$expected"
    done < "$COUNTS_BEFORE"
    echo 'END $$;'
  } >> "$RESTORE_SQL"

  # -1 = single transaction. Any error (data, counter fix or count mismatch) rolls EVERYTHING back.
  if psql_target -1 -v ON_ERROR_STOP=1 -q < "$RESTORE_SQL"; then
    rm -f "$RESTORE_SQL"
    ok "Data restored, counters fixed and every row count verified (committed)"
  else
    rm -f "$RESTORE_SQL"
    echo
    warn "Restore FAILED. Making sure the database is completely empty..."
    left="$(table_counts | awk -F'|' '$2 > 0 {n++} END {print n+0}')"
    if [ "$left" -gt 0 ]; then
      warn "$left table(s) still had rows. Emptying all tables..."
      wipe_all_data
      left="$(table_counts | awk -F'|' '$2 > 0 {n++} END {print n+0}')"
    fi
    [ "$left" -eq 0 ] || die "Restore failed AND the database could not be emptied ($left tables still have rows). Do NOT use it. Run the Prisma reset again."
    die "Restore FAILED. The database is EMPTY (no partial data). Your data is safe in: $BACKUP_DIR
   Common causes:
     - 'column \"X\" does not exist' -> add that column to the matching prisma/migrations/*/migration.sql
     - 'Row count mismatch'          -> the dump and the new structure disagree; check the table named in the error
   After fixing: run the Prisma reset, then:  $0 --restore-only $BACKUP_DIR"
  fi
else
  warn "No data dump in $BACKUP_DIR: nothing to restore"
fi

# ----------------------------- step 7: verify --------------------------------
step "Step 7: Final verification (independent connection)"
env DATABASE_URL="$PRISMA_DATABASE_URL" $PRISMA_CMD migrate status || warn "migrate status reported a problem. Read the message above."

if [ -s "$COUNTS_BEFORE" ]; then
  echo
  printf '%-42s %8s %8s\n' "table" "before" "after"
  bad=0
  while read -r tbl before; do
    [ -z "$tbl" ] && continue
    after="$(psql_host -At -c "SELECT count(*) FROM public.\"$tbl\"" 2>/dev/null || echo MISSING)"
    if [ "$before" = "$after" ]; then
      printf '%-42s %8s %8s  %sOK%s\n' "$tbl" "$before" "$after" "$c_green" "$c_off"
    else
      printf '%-42s %8s %8s  %sMISMATCH%s\n' "$tbl" "$before" "$after" "$c_red" "$c_off"
      bad=1
    fi
  done < "$COUNTS_BEFORE"
  [ "$bad" -eq 0 ] || die "Row counts differ after commit. Restore from $FULL_DUMP."
  ok "All row counts match"
fi

echo
ok "DONE. Backups are in: $BACKUP_DIR"
echo "   Keep them until the application has been tested. They contain real data. Never commit them."