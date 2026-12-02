#!/usr/bin/env bash
# Ported from LifePath tests/db/build-local.sh @ f664ba8
# Builds a throwaway local database from supabase/migrations: the baseline taken from the live database, then any
# newer migrations (Postgres 16+ required):
#   PGHOST=/path/to/socket PGPORT=54329 tests/db/build-local.sh [dbname]
# Each file runs in one transaction, as `supabase db push` applies it. Never point this at Supabase.
set -euo pipefail
export PGOPTIONS="${PGOPTIONS:-} -c client_min_messages=warning"
db="${1:-buildpath_test}"; here="$(cd "$(dirname "$0")" && pwd)"; root="$here/../.."; user="${PGUSER:-postgres}"
dropdb --if-exists -U "$user" "$db"; createdb -U "$user" "$db"
psql -U "$user" -d "$db" -v ON_ERROR_STOP=1 -q -f "$here/supabase-stub.sql"
applied=0
for f in "$root"/supabase/migrations/*.sql; do
  # pg_cron and pg_stat_statements are Supabase services: pg_cron is stubbed in supabase-stub.sql.
  sed -E 's/create extension if not exists (pg_cron|"pg_stat_statements")[^;]*;//I' "$f" | psql -U "$user" -d "$db" -v ON_ERROR_STOP=1 -q -X --single-transaction >/dev/null \
    || { echo "Migration failed: $(basename "$f")" >&2; exit 1; }
  applied=$((applied+1))
done
echo "Built $db: $applied migration(s) applied."
