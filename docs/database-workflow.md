# How database changes are made

Adapted from LifePath `docs/database-workflow.md` @ f664ba8.

There is one route for every schema change:

**migration file in the repo → loaded into a local throwaway database → applied to production → checked → merged.**

Nothing is ever run by hand in the Supabase SQL editor without a file in `supabase/migrations/`. The SQL editor is
fine for read-only queries.

| | Supabase project | Ref |
|---|---|---|
| Production | BuildPath | `cdlhqovdfiolkpfzbtqu` |
| Staging | none yet (a second project may cost money; waiting on the owner) | |

Production and pull-request previews use the same production database, so a preview of your PR runs against live
data.

## 1. Write the migration

```bash
echo "supabase/migrations/$(date -u +%Y%m%d%H%M%S)_short_snake_case_name.sql"
```

- The timestamp must be later than the newest version in the live record (`supabase_migrations.schema_migrations`).
- Production keeps running the old code while the migration goes in, so make changes additive: add columns, tables
  and functions first, backfill, then switch reads. Remove old things in a later migration once no deployed code
  uses them. Keep anything a migration would delete in an Undo table.
- A new table gets RLS in the same file, built on `private.can_project(project_id, capability)`
  (or `private.is_org_member(organization_id)` for organization-scoped tables).

## 2. Check it locally

```bash
npm run test:db
```

This checks the file layout and loads the baseline and every newer migration into an in-memory database (PGlite,
never Supabase). For a real Postgres (16 or newer):

```bash
PGHOST=/path/to/socket PGPORT=54329 tests/db/build-local.sh
```

To see what your migration changes in the schema, take a snapshot before and after and diff the two files:

```bash
npm run -s db:snapshot > after.tsv
```

## 3. Apply it to production

Follow `CLAUDE.md` on who approves a production change. Apply the file itself, in one transaction, together with
its line in the migration record, so the record carries the file's own timestamp:

```bash
eval "$(supabase db dump --linked --dry-run 2>/dev/null | grep '^export PG')"   # the CLI's temporary login, not printed
f=supabase/migrations/<timestamp>_<name>.sql
PGOPTIONS="-c role=postgres -c lock_timeout=10s" psql -X -q -v ON_ERROR_STOP=1 --single-transaction -f "$f" \
  -c "insert into supabase_migrations.schema_migrations(version,name) values('<timestamp>','<name>')"
```

If anything fails, nothing is applied. Apply before the code that needs it reaches `main`.

The Supabase MCP `apply_migration` tool also works, but it records the change under the time it ran, so the file
must then be renamed to the recorded version (`list_migrations`) before merging. `supabase db push` becomes the
better tool once the live record has been tidied; see `supabase/README.md`.

## 4. Check production, then merge

Run `scripts/schema-snapshot.sql` against production (read-only; SQL editor or MCP `execute_sql`), save the
`snapshot` cell to `live.tsv`, and compare:

```bash
node scripts/schema-snapshot.mjs --diff live.tsv
```

`onlyLive`, `onlyRepo` and `differs` must all be **0**. `platform` lists extensions Supabase manages itself, which
are expected. Then merge.

## If something drifts anyway

Run step 4. For each difference, write a catch-up migration that brings the repo in line with production, and
confirm the diff reaches 0 before applying anything anywhere.
