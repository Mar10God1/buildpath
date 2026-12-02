// Core Phase 4 in the database: a photo's details file a capture nobody filed, never one a person did, with Undo.
import assert from 'node:assert/strict';
import {fullSchemaDb} from './helpers/full-schema-db.mjs';
import {fakeClient} from './helpers/fake-client.mjs';
import {undoAutomation} from '../lib/core/automation-server.ts';
const db=await fullSchemaDb();
const q=async(s,a=[])=>(await db.query(s,a)).rows,one=async(s,a=[])=>Object.values((await db.query(s,a)).rows[0]??{})[0];
const id=x=>'00000000-0000-4000-8000-0000000000'+x,[OWNER,VIEWER,OTHER]=['c1','c2','c4'].map(id),[A,B,C]=['b1','b2','b3'].map(id);
await db.exec(`insert into auth.users(id,email) values('${OWNER}','o@example.invalid'),('${VIEWER}','v@example.invalid'),('${OTHER}','x@example.invalid');
insert into public.organizations(id,name,created_by) values('${id('a1')}','One','${OWNER}'),('${id('a2')}','Two','${OTHER}');
insert into public.organization_members(organization_id,user_id,role) values('${id('a1')}','${OWNER}','owner'),('${id('a1')}','${VIEWER}','viewer'),('${id('a2')}','${OTHER}','owner'),('${id('a2')}','${OWNER}','owner');
insert into public.projects(id,organization_id,name,created_by) values('${A}','${id('a1')}','A','${OWNER}'),('${B}','${id('a1')}','B','${OWNER}'),('${C}','${id('a2')}','C','${OTHER}');`);
const as=async(user,writer,fn,rls=true)=>{await new Promise(d=>setTimeout(d,3));await db.exec(`select set_config('request.jwt.claim.sub','${user}',false),set_config('buildpath.writer','${writer}',false);${rls?'set role authenticated':''}`);
 try{return await fn();}finally{await db.exec(`reset role;select set_config('request.jwt.claim.sub','',false),set_config('buildpath.writer','',false)`);}};
const add=(chosen,type='progress')=>as(OWNER,'',async()=>{
 const e=await one(`insert into public.evidence(project_id,evidence_type,storage_path,created_by) values($1,'photo',$2,$3) returning id`,[A,A+'/x.jpg',OWNER]);
 return (await q(`insert into public.field_submissions(project_id,submitted_by,submission_type,storage_path,evidence_id,job_chosen) values($1,$2,$3,$4,$5,$6) returning *`,[A,OWNER,type,A+'/x.jpg',e,chosen]))[0];});
const get=async i=>(await q('select * from public.field_submissions where id=$1',[i]))[0];
const file=(i,p,who=OWNER)=>as(who,'photo_metadata',()=>q(`update public.field_submissions set project_id=$2,occurred_at='2026-06-14T14:05:00Z' where id=$1`,[i,p]));
for(const t of ['weather','delay'])assert.ok(await add(true,t),t+' saves');
// Nobody picked the job: the photo files it, its document follows, and Undo puts both back.
let s=await add(false);await file(s.id,B);let r=await get(s.id);
assert.equal(r.project_id,B);assert.equal(r.confidence_scores.job.s,5);assert.equal(r.occurred_at.toISOString(),'2026-06-14T14:05:00.000Z');
assert.equal(await one('select project_id from public.evidence where id=$1',[s.evidence_id]),B);
let log=(await q(`select * from public.automation_log where record_id=$1`,[s.id]))[0];
assert.equal(log.kind,'field_submissions.update');assert.equal(log.needs,'view_field');assert.equal(log.project_id,B);
await assert.rejects(()=>undoAutomation(fakeClient(db,VIEWER),log.id));assert.equal((await get(s.id)).project_id,B,'a viewer cannot undo');
await assert.rejects(()=>undoAutomation(fakeClient(db,OTHER),log.id));
await undoAutomation(fakeClient(db,OWNER),log.id);r=await get(s.id);
assert.equal(r.project_id,A);assert.equal(r.confidence_scores.job.s,2);assert.equal(await one('select project_id from public.evidence where id=$1',[s.evidence_id]),A);
// A person picked it: the job stays, the time is still filled in.
s=await add(true);await file(s.id,B);r=await get(s.id);assert.equal(r.project_id,A,'a person\'s job stays');assert.equal(r.confidence_scores.taken.s,5);
assert.equal(await one('select project_id from public.evidence where id=$1',[s.evidence_id]),A);
// Never to another company, even for someone in both.
s=await add(false);await assert.rejects(()=>file(s.id,C),/same company/);assert.equal((await get(s.id)).project_id,A);
// Someone else's document is never dragged along.
const mine=await as(VIEWER,'',()=>one(`insert into public.evidence(project_id,evidence_type,storage_path,created_by) values($1,'photo','z',$2) returning id`,[A,VIEWER]),false);
s=await add(false);await as(OWNER,'',()=>q('update public.field_submissions set evidence_id=$2 where id=$1',[s.id,mine]));await file(s.id,B);
assert.equal(await one('select project_id from public.evidence where id=$1',[mine]),A);
// Safety captures stay hidden in the log.
s=await add(false,'incident');await file(s.id,B);assert.equal(await one('select safety from public.automation_log where record_id=$1',[s.id]),true);
console.log('field captures in the database: ok');
