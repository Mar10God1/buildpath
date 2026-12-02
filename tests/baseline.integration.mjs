// Ported from LifePath tests/baseline.integration.mjs @ f664ba8
// The baseline migration (the whole schema, taken from the live database) and every newer migration load into an
// empty database that stands in for a new Supabase project, every function body is accepted against the finished
// schema, and the security-critical pieces are all there. Runs on a throwaway in-memory database (PGlite), never
// Supabase.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {PGlite} from '@electric-sql/pglite';
import {pgcrypto} from '@electric-sql/pglite/contrib/pgcrypto';
import {uuid_ossp} from '@electric-sql/pglite/contrib/uuid_ossp';

const dir = 'supabase/migrations';
const files = fs.readdirSync(dir).filter(f => f.endsWith('.sql')).sort();
assert.equal(files[0], '20261202043500_baseline_from_live.sql');
const db = new PGlite({extensions: {pgcrypto, uuid_ossp}});
// What a new Supabase project already has before any migration runs (only the parts the schema touches).
await db.exec(fs.readFileSync('tests/db/supabase-stub.sql', 'utf8'));
// pg_cron and pg_stat_statements are Supabase services; cron is stood in for by the stub.
const local = sql => sql.replace(/create extension if not exists (pg_cron|"pg_stat_statements")[^;]*;/gi, '');
for (const f of files) {
  try { await db.exec(local(fs.readFileSync(`${dir}/${f}`, 'utf8'))); }
  catch (e) { throw new Error(`${f} did not load: ${e.message}`); }
}

// Every function body, checked against the finished schema (the baseline creates them without checking, so the
// order of definitions doesn't matter).
const functions = (await db.query(`select pg_get_functiondef(p.oid) definition from pg_proc p join pg_namespace n on n.oid=p.pronamespace
 where n.nspname in ('public','private') and p.prokind='f'`)).rows;
await db.exec('set check_function_bodies = true;');
for (const fn of functions) await db.exec(fn.definition);
await db.exec('reset check_function_bodies;');

const one = async (sql, params) => Object.values((await db.query(sql, params)).rows[0])[0];
// Raise these counts in the same change as the migration that adds the table, function, bucket or policy.
assert.equal(await one(`select count(*)::int from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname in ('public','private') and c.relkind='r'`), 55, 'all tables');
assert.ok(await one(`select count(*)::int from pg_proc p join pg_namespace n on n.oid=p.pronamespace where n.nspname in ('public','private')`) >= 16, 'all functions');
// The 14 tables the code read before any file in the repo created them (Phase 0 of docs/LIFEPATH_CORE_PORT.md).
for (const t of ['field_submissions','ingestion_jobs','extraction_candidates','project_requirements','project_field_invites',
  'project_module_preferences','project_user_preferences','vendor_documents','vendor_invites','vendor_profiles',
  'vendor_project_assignments','vendor_requirement_templates','vendor_requirements','vendor_responses']) {
  assert.equal(await one(`select to_regclass($1) is not null`, [`public.${t}`]), true, `public.${t} is in the repo`);
}
assert.deepEqual((await db.query(`select n.nspname||'.'||c.relname t from pg_class c join pg_namespace n on n.oid=c.relnamespace
 where n.nspname in ('public','private') and c.relkind='r' and not c.relrowsecurity`)).rows, [], 'every table has row level security');
assert.equal(await one(`select count(*)::int from storage.buckets`), 5, 'storage buckets');
assert.equal(await one(`select count(*)::int from storage.buckets where public`), 0, 'no public buckets');
assert.equal(await one(`select count(*)::int from pg_policies where schemaname='storage'`), 17, 'storage policies');
assert.equal(await one(`select count(*)::int from auth.users`), 0, 'no account data');
assert.equal(await one(`select count(*)::int from public.projects`), 0, 'no project data');
assert.equal(await one(`select has_schema_privilege('anon','private','usage')`), false, 'signed-out visitors cannot use the private schema');
console.log(`Baseline: ${files.length} migration file(s) load into an empty database, every function body checks, security pieces present.`);

// Access rules, with made-up accounts: an org owner reaches their project, an outsider and a signed-out visitor don't.
const [owner, outsider] = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'];
const org = '33333333-3333-4333-8333-333333333333', project = '44444444-4444-4444-8444-444444444444';
await db.exec(`
insert into auth.users(id,email) values('${owner}','owner@example.invalid'),('${outsider}','outsider@example.invalid');
insert into public.organizations(id,name,created_by) values('${org}','Example Builders','${owner}');
insert into public.organization_members(organization_id,user_id,role) values('${org}','${owner}','owner');
insert into public.projects(id,organization_id,name,created_by) values('${project}','${org}','Example Remodel','${owner}');`);
const as = async (role, uid, sql) => {
  await db.exec(`set role ${role}; select set_config('request.jwt.claim.sub','${uid ?? ''}',false), set_config('request.jwt.claims','${uid ? JSON.stringify({sub: uid, role}) : ''}',false);`);
  try { return (await db.query(sql)).rows; } finally { await db.exec('reset role'); }
};
assert.equal((await as('authenticated', owner, 'select id from public.projects')).length, 1, 'the owner reads their project');
assert.equal((await as('authenticated', owner, `select private.can_project('${project}','manage_access') ok`))[0].ok, true, 'the owner manages access');
assert.equal((await as('authenticated', outsider, 'select id from public.projects')).length, 0, 'an outsider reads no projects');
assert.equal((await as('authenticated', outsider, `select private.can_project('${project}','view_project') ok`))[0].ok, false, 'an outsider has no capability');
assert.equal((await as('authenticated', outsider, `update public.projects set name='x' where id='${project}' returning id`)).length, 0, 'an outsider cannot edit');
assert.equal((await as('anon', null, 'select id from public.projects')).length, 0, 'a signed-out visitor reads no projects');
await assert.rejects(as('anon', null, 'select 1 from public.consultation_audit_log'), /permission denied/, 'a signed-out visitor cannot read the audit log');
console.log('PASS owner access, outsider isolation and signed-out visitor checks');
await db.close();
