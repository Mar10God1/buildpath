# Database migrations

Adapted from LifePath `supabase/README.md` @ f664ba8.

`migrations/` builds the database BuildPath, ConsultationPath and the demo verticals share. It starts with one
baseline file, `20261202043500_baseline_from_live.sql`, which creates the whole schema as it stood in the live
database (Supabase project `cdlhqovdfiolkpfzbtqu`) on 2026-12-02, then any newer changes in timestamp order.

The baseline was written by `pg_dump` (schema only) from the live database, then checked by loading it into empty
databases (a local Postgres 17 and the PGlite test engine) and comparing every table, column, constraint, index,
function, policy, trigger, privilege and storage bucket with live. They matched. It holds no row data.

## Building a database

- **New empty Supabase project (staging, recovery):** `supabase link --project-ref <ref>` then `supabase db push`.
  The baseline runs first, then anything newer.
- **Local throwaway database:** `PGHOST=… PGPORT=… tests/db/build-local.sh` (Postgres 16 or newer).
- **The live database:** already matches the baseline, and the baseline is recorded there as applied. Never run
  the baseline there.

## Adding a change

1. Never run schema-changing SQL by hand in the Supabase SQL editor without saving it here. That is how 14 tables
   came to exist in the live database with no file in the repo.
2. Create one new file in `migrations/` named `<YYYYMMDDHHMMSS>_<short_snake_case_name>.sql`, using the current UTC
   time. It must be newer than the baseline and newer than every version in the live record. Changes that belong to
   the shared core (see `docs/LIFEPATH_CORE_PORT.md`) are named `<timestamp>_core_<name>.sql`.
3. Run `npm run test:db`, then apply it as `docs/database-workflow.md` describes.
4. Don't edit a migration after it has been applied. Make a new one instead.

`tests/migrations-layout.test.cjs` fails if a file is misnamed, two files share a timestamp, a new file is older than
the baseline, or SQL is left loose in `supabase/`. `tests/baseline.integration.mjs` loads the baseline and every
newer migration into a throwaway database and checks the access rules.

## The live database's migration record

The live record lists the 20 older migrations it actually ran, plus the baseline (recorded on 2026-12-02 without
being run). `supabase db push` against live compares that record with this folder and will stop because the 20 older
versions aren't here. Until they are marked as reverted (a record-only change, `supabase migration repair --status
reverted <version>`), apply migrations to live the way `docs/database-workflow.md` describes.

## archive/

`archive/schema.sql` and `archive/old-migrations/` are the SQL files the baseline replaced. See `archive/README.md`.
They are **not** to be run.
