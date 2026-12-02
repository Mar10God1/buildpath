# Archived SQL (do not run)

These files are superseded by `supabase/migrations/20261202043500_baseline_from_live.sql`, which was taken from the
live database on 2026-12-02 and builds the whole schema on its own.

- `schema.sql`: the original base schema.
- `old-migrations/`: the 8 migration files the repo held before the baseline.

They are kept for reference only. They were never a complete history: the live database ran 20 migrations, 12 of
them with no file here, and two of these files were applied under different timestamps than their names
(`20261010030000` ran as `20261010034022`, `20261010040000` as `20261010034031`). The first two
(`20261006213000`, `20261006223000`) are not in the live record at all, though the tables they create are live.
