// The public demo (20261202131000) and company billing (20261202130000): try to get past them.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {fullSchemaDb} from './helpers/full-schema-db.mjs';
const db = await fullSchemaDb();
const id = x => '00000000-0000-4000-8000-0000000000' + x;
const [A, M, O, P] = ['c1', 'c2', 'a1', 'b1'].map(id), D = 'de300000-0000-4000-8000-000000000001', DO = 'de300000-0000-4000-8000-0000000000a0', DP = 'de300000-0000-4000-8000-000000000201';
await db.exec(`insert into auth.users(id,email) values('${A}','a@example.invalid'),('${M}','m@example.invalid');
insert into public.organizations(id,name,created_by) values('${O}','A','${A}');
insert into public.organization_members(organization_id,user_id,role) values('${O}','${A}','owner'),('${O}','${M}','member') on conflict do nothing;
insert into public.projects(id,organization_id,name,created_by) values('${P}','${O}','A','${A}');`);
const seed = fs.readFileSync('supabase/seed/demo_account.sql', 'utf8');
await db.exec(seed); await db.exec(seed);
const as = async (uid, meta, sql, args = [], role = 'authenticated') => {
  await db.exec(`select set_config('request.jwt.claim.sub','${uid}',false), set_config('request.jwt.claims','${JSON.stringify({sub: uid, email: 'x@example.invalid', role, app_metadata: meta})}',false); set role ${role}`);
  try { return (await db.query(sql, args)).rows; } finally { await db.exec(`reset role; select set_config('request.jwt.claim.sub','',false), set_config('request.jwt.claims','',false)`); }
};
const demo = (s, x) => as(D, {bp_read_only: true}, s, x), a = (s, x) => as(A, {}, s, x), m = (s, x) => as(M, {}, s, x);

// Reads: its own three jobs and nothing else.
assert.equal((await demo('select id from public.projects')).length, 3);
assert.equal((await demo('select id from public.organizations')).length, 1);
for (const t of ['project_events', 'evidence', 'change_orders', 'daily_logs', 'project_activities', 'companies', 'people', 'vendor_profiles']) assert.ok((await demo(`select * from public.${t}`)).length > 0, t + ' has demo data');
assert.equal((await a('select id from public.projects')).length, 1, 'others do not see the demo');
// Every table has the guard, including ones added later.
const bare = (await db.query(`select n.nspname||'.'||c.relname t from pg_class c join pg_namespace n on n.oid=c.relnamespace where n.nspname in('public','private') and c.relkind in('r','p') and not exists(select 1 from pg_trigger g where g.tgrelid=c.oid and g.tgname='aaa_read_only_guard')`)).rows;
assert.deepEqual(bare, [], 'add aaa_read_only_guard to new tables');
// Writes.
for (const s of [`update public.projects set name='x' where id='${DP}'`, `delete from public.evidence where project_id='${DP}'`, `insert into public.project_events(project_id,event_type,title) values('${DP}','x','x')`,
  `insert into public.organizations(name,created_by) values('x','${D}')`, `select public.use_ai('text')`, `select public.create_guest_upload_link('${DP}','x',repeat('a',64))`])
  await assert.rejects(() => demo(s), /read-only demo/, s);
await assert.rejects(() => demo(`insert into storage.objects(bucket_id,name) values('project-assets','${DP}/x.jpg')`));
assert.equal((await a(`update public.projects set name='B' where id='${P}' returning id`)).length, 1, 'normal accounts still can');
assert.equal((await a(`select public.use_ai('text') r`))[0].r.allowed, true);
// Nobody can put their own job in front of visitors.
await assert.rejects(() => a(`insert into public.project_field_contributors(project_id,user_id) values('${P}','${D}')`), /cannot be added/);
await assert.rejects(() => a(`insert into public.project_access_grants(project_id,user_id,role) values('${P}','${D}','viewer')`));
// The account's own sign-in.
for (const s of [`update auth.users set encrypted_password='x' where id='${D}'`, `update auth.users set email='x@x.co' where id='${D}'`, `update auth.users set email_change='x@x.co' where id='${D}'`, `update auth.users set raw_user_meta_data='{"a":1}' where id='${D}'`, `delete from auth.users where id='${D}'`,
  `insert into auth.identities(user_id,provider,provider_id) values('${D}','google','1')`]) await assert.rejects(() => db.exec(s), /read-only/, s);
await db.exec(`update auth.users set last_sign_in_at=now(), recovery_token='t' where id='${D}'; update auth.users set email='n@example.invalid' where id='${M}'`);

// Billing.
const S = (s, x) => as(A, {}, s, x, 'service_role');
const rec = plan => S(`select public.record_company_checkout('cs_1','${O}','${A}',$1,3,'cus_1','sub_1','active',now(),false)`, [plan]);
await rec('crew'); await rec('crew');
let st = (await a(`select public.company_billing_status('${O}') s`))[0].s;
assert.deepEqual([st.people, st.current.plan, st.current.seats, 'stripe_customer_id' in st.current], [2, 'crew', 3, false]);
await S(`select public.update_company_subscription('sub_1','company','active',null,null)`);
assert.equal((await a(`select public.company_billing_status('${O}') s`))[0].s.current.plan, 'company', 'a plan switch is saved');
await S(`select public.update_company_subscription('sub_1',null,'canceled',null,null)`);
st = (await a(`select public.company_billing_status('${O}') s`))[0].s; assert.equal(st.current, null);
assert.equal((await S(`select public.company_billing_customer('${O}') c`))[0].c, 'cus_1');
await assert.rejects(() => m(`select public.company_billing_status('${O}')`), /owner/);
await assert.rejects(() => demo(`select public.company_billing_status('${O}')`), /owner/);
for (const s of ['select * from public.company_billing', `select public.company_billing_customer('${O}')`, `select public.update_company_subscription('sub_1',null,'active',1,null)`]) await assert.rejects(() => a(s), /permission denied/);
console.log('read-only demo and billing: passed'); await db.close();
