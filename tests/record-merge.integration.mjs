// Core Phase 5 in the database: merging keeps everything, hides the extra copy, and Unmerge puts every link back.
import assert from 'node:assert/strict';
import {fullSchemaDb} from './helpers/full-schema-db.mjs';
import {fakeClient} from './helpers/fake-client.mjs';
import {undoAutomation} from '../lib/core/automation-server.ts';
const db=await fullSchemaDb();
const q=async(s,a=[])=>(await db.query(s,a)).rows,one=async(s,a=[])=>Object.values((await db.query(s,a)).rows[0]??{})[0];
const id=x=>'00000000-0000-4000-8000-0000000000'+x,[OWNER,PM,OUT]=['c1','c2','c4'].map(id),[A,B]=['b1','b2'].map(id),ORG=id('a1');
await db.exec(`insert into auth.users(id,email) values('${OWNER}','o@example.invalid'),('${PM}','p@example.invalid'),('${OUT}','x@example.invalid');
insert into public.organizations(id,name,created_by) values('${ORG}','One','${OWNER}'),('${id('a2')}','Two','${OUT}');
insert into public.organization_members(organization_id,user_id,role) values('${ORG}','${OWNER}','owner'),('${ORG}','${PM}','member'),('${id('a2')}','${OUT}','owner');
insert into public.projects(id,organization_id,name,created_by) values('${A}','${ORG}','A','${OWNER}'),('${B}','${ORG}','B','${OWNER}');
insert into public.project_access_grants(project_id,user_id,role) values('${A}','${PM}','project_manager');`);
const as=async(user,fn)=>{await db.exec(`select set_config('request.jwt.claim.sub','${user}',false),set_config('buildpath.writer','',false);set role authenticated`);
 try{return await fn();}finally{await db.exec(`reset role;select set_config('request.jwt.claim.sub','',false),set_config('buildpath.writer','',false)`);}};
const own=fn=>as(OWNER,fn);
const ins=(t,o)=>own(()=>one(`insert into public.${t}(${Object.keys(o).join(',')}) values(${Object.keys(o).map((_,i)=>'$'+(i+1)).join(',')}) returning ${t==='evidence_links'?'entity_id':'id'}`,Object.values(o)));
const merge=(who,t,keep,others,auto=false)=>as(who,()=>one('select public.merge_records($1,$2,$3,$4,$5)',[t,keep,others,auto,'Same company name']));
const undo=(who,h)=>as(who,()=>q('select public.undo_record_merge($1)',[h]));
const TABLES=['companies','people','project_events','project_participants','vendor_profiles','relationships','evidence_links','records'];
const snap=async()=>JSON.stringify(await Promise.all(TABLES.map(async t=>(await q(`select to_jsonb(x)-array['updated_at','confidence_scores'] j from public.${t} x order by 1`)).map(r=>r.j))));

const k=await ins('companies',{organization_id:ORG,name:'ABC Electric'}),c=await ins('companies',{organization_id:ORG,name:'ABC Electrical LLC',company_type:'subcontractor'});
const doc=await ins('evidence',{project_id:A,evidence_type:'document',title:'Contract',created_by:OWNER}),doc2=await ins('evidence',{project_id:A,evidence_type:'document',title:'Both',created_by:OWNER});
const ev=await ins('project_events',{project_id:A,event_type:'project',title:'Rough-in'});
await ins('evidence_links',{evidence_id:doc,entity_type:'company',entity_id:c});
for(const x of [k,c])await ins('evidence_links',{evidence_id:doc2,entity_type:'company',entity_id:x});
await ins('relationships',{project_id:A,from_type:'company',from_id:c,relationship_type:'performed',to_type:'project_event',to_id:ev});
await ins('relationships',{project_id:A,from_type:'company',from_id:c,relationship_type:'same_as',to_type:'company',to_id:k});
await ins('project_participants',{project_id:A,company_id:c,role:'sub'});for(const x of [k,c])await ins('project_participants',{project_id:A,company_id:x,role:'bidder'});
const worker=await ins('people',{organization_id:ORG,first_name:'Dana',last_name:'Ruiz',company_id:c});
const vp=await ins('vendor_profiles',{organization_id:ORG,company_id:c,legal_name:'ABC Electrical LLC'});

// Everything moves; the copy is hidden, not deleted.
const before=await snap();
let h=await merge(OWNER,'companies',k,[c],true);assert.ok(h);
assert.deepEqual((await own(()=>q('select id from public.companies'))).map(r=>r.id),[k]);
assert.equal(await one('select count(*)::int from public.companies'),2);
assert.equal((await own(()=>q(`select id from public.records where kind='company'`))).length,1);
assert.equal(await one('select company_id from public.people where id=$1',[worker]),k);
assert.equal(await one('select company_id from public.vendor_profiles where id=$1',[vp]),k);
assert.equal(await one('select company_type from public.companies where id=$1',[k]),'subcontractor','a blank field is filled');
assert.equal(await one(`select count(*)::int from public.evidence_links where entity_id=$1`,[k]),2);
assert.equal(await one(`select count(*)::int from public.relationships`),1,'a link to itself is gone');
assert.equal(await one(`select count(*)::int from public.project_participants`),2);
const log=await q(`select * from public.automation_log where kind='record.merge'`);
assert.equal(log.length,1);assert.equal(await one(`select count(*)::int from public.automation_log`),1,'one log entry for the whole merge');
// Unmerge, from the log: every link and document where it was.
await assert.rejects(()=>undoAutomation(fakeClient(db,OUT),log[0].id));
await undo(OWNER,h);assert.equal(await snap(),before,'exactly as before');
assert.ok(await one(`select undone_at from public.automation_log where id=$1`,[log[0].id]));
await assert.rejects(()=>undo(OWNER,h),/already been undone/);
// Never merged on its own again; a person still may.
assert.equal(await merge(OWNER,'companies',k,[c],true),null);
h=await merge(OWNER,'companies',k,[c]);
// What a person changes after a merge stays theirs.
await own(()=>q(`update public.companies set company_type='vendor' where id=$1`,[k]));
await own(()=>q('update public.people set company_id=null where id=$1',[worker]));
await undo(OWNER,h);
assert.equal(await one('select company_type from public.companies where id=$1',[k]),'vendor');
assert.equal(await one('select company_id from public.people where id=$1',[worker]),null);
// Access: no outsider, and nobody moves links on a job they cannot edit.
await assert.rejects(()=>merge(OUT,'companies',k,[c]),/access/);
const bOnly=await ins('project_participants',{project_id:B,company_id:c,role:'sub'});
await assert.rejects(()=>merge(PM,'companies',k,[c]),/vendor profile|job you cannot edit/);
assert.equal(await one('select company_id from public.project_participants where id=$1',[bOnly]),c);
// The stamp cannot be set by hand, saved rows cannot be read, and the helper functions are not callable.
await own(()=>q('update public.companies set merged_into_id=$1 where id=$2',[k,c]));
assert.equal(await one('select merged_into_id from public.companies where id=$1',[c]),null);
await assert.rejects(()=>own(()=>q('select before_state from public.record_merge_history')),/permission/);
await assert.rejects(()=>as(OUT,()=>q(`select private.can_merge('people','{}')`)),/permission/);
// A copy with a locked name is never the one hidden.
await own(()=>q(`insert into public.locked_fields(source_table,source_id,field) values('companies',$1,'legal_name')`,[c]));
await assert.rejects(()=>merge(OWNER,'companies',k,[c]),/locked/);
await own(()=>q('delete from public.locked_fields'));
// Two merges in a row come apart newest first.
const p=await Promise.all(['a@x.co',null,null].map((email,i)=>i)).then(async()=>{const r=[];for(const e of ['a@x.co',null,null])r.push(await ins('people',{organization_id:ORG,first_name:'Sam',last_name:'Lee',email:e}));return r;});
const h1=await merge(OWNER,'people',p[1],[p[2]]),h2=await merge(OWNER,'people',p[0],[p[1]]);
await assert.rejects(()=>undo(OWNER,h1),/later merge|merged again later/);
await undo(OWNER,h2);await undo(OWNER,h1);
assert.equal(await one('select count(*)::int from public.people where merged_into_id is not null'),0);
// Kept apart by a person: not merged automatically.
await own(()=>q('select public.keep_records_apart($1,$2)',['people',[p[0],p[1]]]));
assert.equal(await merge(OWNER,'people',p[0],[p[1]],true),null);
// Timeline events, including the safety rule.
const e2=await ins('project_events',{project_id:A,event_type:'project',title:'Rough-in',description:'x',cost_impact:50});
const es=await ins('project_events',{project_id:A,event_type:'injury',title:'Fall'}),es2=await ins('project_events',{project_id:A,event_type:'injury',title:'Fall'});
await assert.rejects(()=>merge(PM,'project_events',es,[es2]),/access/);
const eb=await ins('project_events',{project_id:B,event_type:'project',title:'Rough-in'});
await assert.rejects(()=>merge(OWNER,'project_events',ev,[eb]),/different jobs/);
const s0=await snap(),he=await merge(PM,'project_events',ev,[e2]);
assert.equal(+await one('select cost_impact from public.project_events where id=$1',[ev]),50);
await undo(PM,he);assert.equal(await snap(),s0);
// An event that became a safety incident after the merge: undoing it needs safety access, whichever copy changed.
const hs=await merge(PM,'project_events',ev,[e2]);
for(const x of [ev,e2]){
 await q(`update public.project_events set event_type='injury' where id=$1`,[x]);
 await assert.rejects(()=>undo(PM,hs),/access/);
 assert.equal(+await one('select cost_impact from public.project_events where id=$1',[ev]),50);
 await q(`update public.project_events set event_type='project' where id=$1`,[x]);
}
// A moved link that now belongs to a job the person cannot edit stays put.
const k3=await ins('project_events',{project_id:A,event_type:'project',title:'Slab'}),c3=await ins('project_events',{project_id:A,event_type:'project',title:'Slab'});
const rel=await ins('relationships',{project_id:A,from_type:'project_event',from_id:c3,relationship_type:'follows',to_type:'project_event',to_id:ev});
const hl=await merge(PM,'project_events',k3,[c3]);
await q('update public.relationships set project_id=$1 where id=$2',[B,rel]);
await assert.rejects(()=>undo(PM,hl),/job you cannot edit/);
assert.equal(await one('select from_id from public.relationships where id=$1',[rel]),k3);
await undo(OWNER,hl);
// A company merge and a later person merge share a link: they come apart newest first and nothing is left behind.
const [ck,cc]=[await ins('companies',{organization_id:ORG,name:'Zed Roofing'}),await ins('companies',{organization_id:ORG,name:'Zed Roofing LLC'})];
const [pk,pc]=[await ins('people',{organization_id:ORG,first_name:'Ana',last_name:'Paz',email:'z@x.co'}),await ins('people',{organization_id:ORG,first_name:'Ana',last_name:'Paz',email:'z@x.co'})];
await ins('project_participants',{project_id:A,company_id:cc,person_id:pc,role:'roofer'});
const z0=await snap(),z1=await merge(OWNER,'companies',ck,[cc]),z2=await merge(OWNER,'people',pk,[pc]);
await assert.rejects(()=>undo(OWNER,z1),/later merge/);
await undo(OWNER,z2);await undo(OWNER,z1);assert.equal(await snap(),z0);
console.log('record merges in the database: ok');
