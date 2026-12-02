// Core Phase 8 in the database: guest upload links.
import assert from 'node:assert/strict';
import {fullSchemaDb} from './helpers/full-schema-db.mjs';
const db=await fullSchemaDb();
const q=async(s,a=[])=>(await db.query(s,a)).rows,one=async(s,a=[])=>Object.values((await db.query(s,a)).rows[0]??{})[0];
const id=x=>'00000000-0000-4000-8000-0000000000'+x,[OWNER,VIEWER,OUT]=['c1','c2','c3'].map(id),P=id('b1'),ORG=id('a1'),H='a'.repeat(64),H2='b'.repeat(64);
await db.exec(`insert into auth.users(id,email) values('${OWNER}','o@example.invalid'),('${VIEWER}','v@example.invalid'),('${OUT}','x@example.invalid');
insert into public.organizations(id,name,created_by) values('${ORG}','One','${OWNER}');
insert into public.organization_members(organization_id,user_id,role) values('${ORG}','${OWNER}','owner'),('${ORG}','${VIEWER}','member');
insert into public.projects(id,organization_id,name,created_by) values('${P}','${ORG}','A','${OWNER}');`);
const as=async(u,fn)=>{await db.exec(`select set_config('request.jwt.claim.sub','${u}',false);set role authenticated`);try{return await fn();}finally{await db.exec(`reset role;select set_config('request.jwt.claim.sub','',false)`);}};
const srv=async fn=>{await db.exec('set role service_role');try{return await fn();}finally{await db.exec('reset role');}};
const reserve=(s,o={})=>srv(()=>one('select public.guest_upload_reserve($1,$2,$3,$4,$5,$6)',[o.t||H,s,o.h||H,o.n??'Sam',o.note??'hi',o.b??0]));
const publish=(r,photos=[])=>srv(()=>q('select public.guest_upload_publish($1,$2,$3)',[r.id,r.attempt,photos]));
for(const u of [VIEWER,OUT])await assert.rejects(()=>as(u,()=>q('select public.create_guest_upload_link($1,$2,$3)',[P,'Sub',H])),/do not have access/);
const link=await as(OWNER,()=>one('select public.create_guest_upload_link($1,$2,$3)',[P,'Sub',H]));
await assert.rejects(()=>as(OWNER,()=>q('select token_hash from public.guest_upload_links')),/permission/);
for(const role of ['anon','authenticated'])for(const f of [`guest_upload_page('${H}')`,`guest_upload_reserve('${H}','${id('01')}','${H}','a','b',0)`,`guest_upload_publish('${id('01')}','${id('01')}','{}')`]){await db.exec('set role '+role);await assert.rejects(()=>q('select public.'+f),/permission/);await db.exec('reset role');}
assert.deepEqual(await srv(()=>one('select public.guest_upload_page($1)',[H])),{label:'Sub',job:'A',open:true});assert.equal(await srv(()=>one('select public.guest_upload_page($1)',[H2]))??null,null);
// Reserve, then publish once. The same send again is the same entry.
const r=await reserve(id('01'));await assert.rejects(()=>reserve(id('01')),/busy/);
for(const bad of [['x/0.jpg'],[r.prefix+'9.jpg'],[r.prefix+'../0.jpg'],[null]])await assert.rejects(()=>publish(r,bad),/invalid/);
await assert.rejects(()=>publish({...r,attempt:id('99')},[r.prefix+'0.jpg']),/invalid/);
await publish(r,[r.prefix+'0.jpg']);assert.equal((await reserve(id('01'))).status,'published');await assert.rejects(()=>reserve(id('01'),{h:H2}),/invalid/);
for(const o of [{n:' '},{n:'x'.repeat(81)},{note:'x'.repeat(2001)},{b:4194305},{b:-1},{t:H2}])await assert.rejects(()=>reserve(id('02'),o));
const r3=await reserve(id('03'),{note:' '});await assert.rejects(()=>publish(r3),/invalid/);
await srv(()=>q('select public.guest_upload_release($1,$2)',[r3.id,r3.attempt]));assert.equal((await reserve(id('03'),{note:' '})).status,'reserved');
// Only field reviewers read it, and only published entries.
const see=u=>as(u,()=>q('select id from public.guest_uploads')),file=u=>as(u,()=>one('select private.guest_upload_file($1)',[r.prefix+'0.jpg']));
assert.deepEqual([(await see(OWNER)).length,(await see(VIEWER)).length,(await see(OUT)).length],[1,0,0]);assert.deepEqual([await file(OWNER),await file(VIEWER),await file(OUT)],[true,false,false]);
for(const u of [OWNER,OUT])await assert.rejects(()=>as(u,()=>q(`insert into public.guest_uploads(link_id,project_id,submission_id,payload_hash,name) values('${link}','${P}','${id('05')}','${H}','x')`)),/permission/);
// Removing hides it and its photo at once; it can be put back.
for(const u of [VIEWER,OUT])await assert.rejects(()=>as(u,()=>q('select public.set_guest_upload_removed($1,true)',[r.id])),/not be found/);
await as(OWNER,()=>q('select public.set_guest_upload_removed($1,true)',[r.id]));assert.equal(await file(OWNER),false);await assert.rejects(()=>reserve(id('01')),/removed/);
assert.equal((await as(OWNER,()=>q('select * from public.removed_guest_uploads($1)',[P]))).length,1);assert.equal((await as(VIEWER,()=>q('select * from public.removed_guest_uploads($1)',[P]))).length,0);
await as(OWNER,()=>q('select public.set_guest_upload_removed($1,false)',[r.id]));assert.equal(await file(OWNER),true);
// Limits.
await db.exec(`insert into public.guest_upload_attempts(link_id) select '${link}' from generate_series(1,30)`);await assert.rejects(()=>reserve(id('06')),/rate_limit/);
await db.exec(`update public.guest_upload_attempts set created_at=now()-interval '1 hour'`);
await db.exec(`insert into public.guest_upload_attempts(link_id,bytes,created_at) values('${link}',268435456,now()-interval '1 hour')`);await assert.rejects(()=>reserve(id('06'),{b:1}),/capacity/);
await db.exec('delete from public.guest_upload_attempts');
await db.exec(`insert into public.guest_uploads(link_id,project_id,submission_id,payload_hash,name) select '${link}','${P}',gen_random_uuid(),'${H}','x' from generate_series(1,500)`);await assert.rejects(()=>reserve(id('06')),/capacity/);
await db.exec(`delete from public.guest_uploads where name='x'`);
// A link closed mid-send takes nothing more; an expired one is closed.
const r7=await reserve(id('07'));for(const u of [VIEWER,OUT])await assert.rejects(()=>as(u,()=>q('select public.close_guest_upload_link($1)',[link])),/not be found/);
await as(OWNER,()=>q('select public.close_guest_upload_link($1)',[link]));await assert.rejects(()=>publish(r7),/closed/);await assert.rejects(()=>reserve(id('08')),/closed/);
await as(OWNER,()=>one('select public.create_guest_upload_link($1,$2,$3)',[P,'Two',H2]));await db.exec(`update public.guest_upload_links set expires_at=now()-interval '1 day' where token_hash='${H2}'`);await assert.rejects(()=>reserve(id('09'),{t:H2}),/closed/);
console.log('guest uploads in the database: ok');
