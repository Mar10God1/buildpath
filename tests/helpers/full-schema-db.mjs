// Ported from LifePath tests/helpers/full-schema-db.mjs @ f664ba8
// A throwaway in-memory database (PGlite) with the Supabase stand-ins and every migration loaded. Never Supabase.
import fs from 'node:fs';
import {PGlite} from '@electric-sql/pglite';
import {pgcrypto} from '@electric-sql/pglite/contrib/pgcrypto';
import {uuid_ossp} from '@electric-sql/pglite/contrib/uuid_ossp';

export const MIGRATIONS = 'supabase/migrations';
export const migrationFiles = () => fs.readdirSync(MIGRATIONS).filter(f => f.endsWith('.sql')).sort();

export async function fullSchemaDb() {
  const db = new PGlite({extensions: {pgcrypto, uuid_ossp}});
  await db.exec(fs.readFileSync('tests/db/supabase-stub.sql', 'utf8'));
  // pg_cron and pg_stat_statements are Supabase services; cron is stood in for by the stub.
  const local = sql => sql.replace(/create extension if not exists (pg_cron|"pg_stat_statements")[^;]*;/gi, '');
  for (const f of migrationFiles()) {
    try { await db.exec(local(fs.readFileSync(`${MIGRATIONS}/${f}`, 'utf8'))); }
    catch (e) { throw new Error(`${f} did not load: ${e.message}`); }
  }
  return db;
}
