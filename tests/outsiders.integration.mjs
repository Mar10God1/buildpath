// Core Phase 8 in the database: outsiders see only their slice.
import assert from 'node:assert/strict';
import {fullSchemaDb} from './helpers/full-schema-db.mjs';
const db=await fullSchemaDb();
const q=async(s,a=[])=>(await db.query(s,a)).rows,one=async(s,a=[])=>Object.values((await db.query(s,a)).rows[0]??{})[0];
const id=x=>'00000000-0000-4000-8000-0000000000'+x,[OWNER,PM,CLIENT,SUB]=['c1','c2','c3','c4'].map(id),[A,B]=['b1','b2'].map(id),ORG=id('a1');
await db.exec(`insert into auth.users(id,email,email_confirmed_at) values('${OWNER}','o@example.invalid',now()),('${PM}','p@example.invalid',now()),('${CLIENT}','c@example.invalid',now()),('${SUB}','s@example.invalid',now());
insert into public.organizations(id,name,created_by) values('${ORG}','One','${OWNER}');
insert into public.organization_members(organization_id,user_id,role) values('${ORG}','${OWNER}','owner'),('${ORG}','${PM}','member');
insert into public.projects(id,organization_id,name,original_budget,created_by) values('${A}','${ORG}','A',900,'${OWNER}'),('${B}','${ORG}','B',1,'${OWNER}');
insert into public.project_activities(project_id,name,trade,planned_start,planned_finish,percent_complete,notes) values('${A}','Wire','Electrical','2026-01-01','2026-01-02',50,'SECRET'),('${A}','Roof','Roofing','2026-01-03','2026-01-04',0,'SECRET'),('${B}','Other','Electrical','2026-01-01','2026-01-02',0,null);
insert into public.change_orders(id,project_id,number,title,amount,status,reason,line_items) values('${id('d1')}','${A}',1,'Sent',10,'sent','SECRET','[{"sub":"SECRET"}]'),('${id('d2')}','${A}',2,'Draft',20,'draft','SECRET','[]'),('${id('d3')}','${B}',1,'Elsewhere',5,'sent',null,'[]');
insert into public.evidence(id,project_id,evidence_type,title,storage_path,created_by) values('${id('e1')}','${A}','inspection','Report','${A}/r.pdf','${OWNER}'),('${id('e2')}','${A}','document','Bid','${A}/bid.pdf','${OWNER}'),('${id('e3')}','${A}','document','Injury','${A}/inj.pdf','${OWNER}');
insert into public.field_submissions(project_id,submitted_by,submission_type,media_type,storage_path,evidence_id) values('${A}','${OWNER}','progress','image/jpeg','${A}/p.jpg',null),('${A}','${OWNER}','incident','image/jpeg','${A}/i.jpg','${id('e3')}');`);
const as=async(u,fn)=>{await db.exec(`select set_config('request.jwt.claim.sub','${u}',false);set role authenticated`);try{return await fn();}finally{await db.exec(`reset role;select set_config('request.jwt.claim.sub','',false)`);}};
const invite=(u,e,kind,level,s=null,trade=null,p=A)=>as(u,()=>one('select public.invite_guest($1,$2,$3,$4,$5,$6,$7)',[p,e,'N',kind,level,s,trade]));
const accept=(u,t)=>as(u,()=>one('select public.accept_guest_invite($1)',[t])),view=(u,g)=>as(u,()=>one('select public.guest_view($1)',[g]));
const share=(g,k,i,on=true)=>as(OWNER,()=>q('select public.share_item($1,$2,$3,$4)',[g,k,i,on])),file=(u,b,p)=>as(u,()=>one('select private.guest_file($1,$2)',[b,p]));
// Only an access manager invites; only the invited, confirmed email accepts, once.
for(const u of [PM,CLIENT])await assert.rejects(()=>invite(u,'x@example.invalid','client','money'),/do not have access/);
let c=await invite(OWNER,' C@example.invalid ','client','basics');
await assert.rejects(()=>accept(SUB,c.token),/not valid/);await assert.rejects(()=>accept(CLIENT,'x'),/not valid/);await assert.rejects(()=>accept(CLIENT,null),/not valid/);
await db.exec(`update auth.users set email_confirmed_at=null where id='${CLIENT}'`);await assert.rejects(()=>accept(CLIENT,c.token),/not valid/);await db.exec(`update auth.users set email_confirmed_at=now() where id='${CLIENT}'`);
await db.exec(`update public.project_guests set expires_at=now()-interval '1 day'`);await assert.rejects(()=>accept(CLIENT,c.token),/not valid/);
const old=c.token;c=await invite(OWNER,'c@example.invalid','client','basics');await assert.rejects(()=>accept(CLIENT,old),/not valid/);
await accept(CLIENT,c.token);await assert.rejects(()=>accept(CLIENT,c.token),/not valid/);
await assert.rejects(()=>as(OWNER,()=>q('select token_hash from public.project_guests')),/permission/);
// Basics: no money, no internal words, and no table at all.
let v=await view(CLIENT,c.id);assert.equal(v.schedule.length,2);assert.equal(v.progress,25);assert.equal(v.photos.length,1);assert.deepEqual(v.change_orders,[]);assert.equal('contract' in v,false);assert.doesNotMatch(JSON.stringify(v),/SECRET|Bid|Injury/);
for(const t of ['projects','project_activities','change_orders','evidence','field_submissions','project_guests','guest_item_shares','companies','people','vendor_profiles'])assert.equal((await as(CLIENT,()=>q(`select id from public.${t}`))).length,0,t);
await assert.rejects(()=>view(SUB,c.id),/not shared/);await assert.rejects(()=>view(OWNER,c.id),/not shared/);
// Money: sent change orders only.
await as(OWNER,()=>q('select public.set_guest_access($1,$2)',[c.id,'money']));
v=await view(CLIENT,c.id);assert.deepEqual(v.change_orders.map(x=>x.title),['Sent']);assert.equal(v.contract,900);assert.doesNotMatch(JSON.stringify(v),/SECRET/);
for(const u of [PM,CLIENT])await assert.rejects(()=>as(u,()=>q('select public.set_guest_access($1,$2)',[c.id,'money'])),/not be found/);
// Selections show with or without a file, and stop the moment one is marked a safety record, by label or by its capture.
await db.exec(`insert into public.evidence(id,project_id,evidence_type,title,storage_path,metadata,created_by) values('${id('e6')}','${A}','selection','Tile',null,'{}','${OWNER}'),('${id('e7')}','${A}','selection','Paint','${A}/paint.pdf','{}','${OWNER}'),('${id('e8')}','${A}','selection','HurtA',null,'{"capture_type":"incident"}','${OWNER}'),('${id('e9')}','${A}','selection','HurtB',null,'{"capture_type":"safety"}','${OWNER}')`);
const picks=async()=>(await view(CLIENT,c.id)).selections.map(x=>x.title).sort();
assert.deepEqual(await picks(),['Paint','Tile']);
for(const t of ['safety','incident','work_injury']){
 for(const e of ['e6','e7']){await db.query(`update public.evidence set metadata=$1 where id=$2`,[JSON.stringify({capture_type:t}),id(e)]);}
 assert.deepEqual(await picks(),[],t);await db.exec(`update public.evidence set metadata='{}' where id in('${id('e6')}','${id('e7')}')`);
}
await db.exec(`insert into public.field_submissions(project_id,submitted_by,submission_type,evidence_id) values('${A}','${OWNER}','incident','${id('e6')}')`);
assert.deepEqual(await picks(),['Paint']);
// One item, without the rest of the job.
await as(OWNER,()=>q('select public.set_guest_access($1,$2)',[c.id,'custom']));
await share(c.id,'change_order',id('d1'));await share(c.id,'document',id('e1'));
for(const [k,i] of [['change_order',id('d2')],['change_order',id('d3')],['document',id('e3')],['document',id('d1')],['x',id('e1')]])await assert.rejects(()=>share(c.id,k,i),/cannot be shared/);
v=await view(CLIENT,c.id);assert.deepEqual(Object.keys(v).sort(),['change_orders','documents','kind','name','sections']);assert.deepEqual(v.documents.map(d=>d.title),['Report']);
assert.deepEqual([await file(CLIENT,'project-evidence',A+'/r.pdf'),await file(CLIENT,'project-evidence',A+'/bid.pdf'),await file(CLIENT,'project-evidence',A+'/inj.pdf'),await file(CLIENT,'field-capture',A+'/p.jpg'),await file(SUB,'project-evidence',A+'/r.pdf')],[true,false,false,false,false]);
// Private kinds are refused, and one re-labelled after sharing stops showing.
for(const [t,meta] of [['safety_report','{}'],['work_injury','{}'],['sub_bid','{}'],['invoice','{}'],['meeting_transcript','{}'],['document','{"capture_type":"incident"}']]){
 await db.query(`update public.evidence set evidence_type=$1,metadata=$2 where id=$3`,[t,meta,id('e1')]);
 assert.equal(await file(CLIENT,'project-evidence',A+'/r.pdf'),false,t);assert.deepEqual((await view(CLIENT,c.id)).documents,[],t);await assert.rejects(()=>share(c.id,'document',id('e1')),/cannot be shared/);
}
await db.exec(`update public.evidence set evidence_type='inspection',metadata='{}' where id='${id('e1')}'`);assert.equal(await file(CLIENT,'project-evidence',A+'/r.pdf'),true);
await as(OWNER,()=>q('select public.set_guest_access($1,$2)',[c.id,'basics']));
assert.deepEqual([await file(CLIENT,'field-capture',A+'/p.jpg'),await file(CLIENT,'field-capture',A+'/i.jpg')],[true,false]);
await share(c.id,'document',id('e1'),false);assert.equal(await file(CLIENT,'project-evidence',A+'/r.pdf'),false);
// A forged row pointing at another company's file opens nothing, as a document or a photo, in either bucket.
const [EVIL,G2]=['c5','c6'].map(id),ORG2=id('a2'),X=id('b9');
await db.exec(`insert into auth.users(id,email,email_confirmed_at) values('${EVIL}','e@example.invalid',now()),('${G2}','g@example.invalid',now());
insert into public.organizations(id,name,created_by) values('${ORG2}','Two','${EVIL}');insert into public.organization_members(organization_id,user_id,role) values('${ORG2}','${EVIL}','owner');
insert into public.projects(id,organization_id,name,created_by) values('${X}','${ORG2}','X','${EVIL}');
insert into public.evidence(id,project_id,evidence_type,title,storage_path,source_system,created_by) values('${id('f1')}','${X}','document','Forged','${A}/r.pdf',null,'${EVIL}'),('${id('f2')}','${X}','document','Forged','${A}/p.jpg','field_capture','${EVIL}'),('${id('f3')}','${X}','document','Dots','${X}/../${A}/r.pdf',null,'${EVIL}');
insert into public.field_submissions(project_id,submitted_by,submission_type,media_type,storage_path) values('${X}','${EVIL}','progress','image/jpeg','${A}/p.jpg');`);
const g2=await invite(EVIL,'g@example.invalid','client','basics',null,null,X);await accept(G2,g2.token);
for(const f of ['f1','f2','f3']){await assert.rejects(()=>as(EVIL,()=>q('select public.share_item($1,$2,$3,true)',[g2.id,'document',id(f)])),/cannot be shared/);
 await db.query('insert into public.guest_item_shares(guest_id,kind,item_id) values($1,$2,$3)',[g2.id,'document',id(f)]);}
assert.deepEqual([await file(G2,'project-evidence',A+'/r.pdf'),await file(G2,'field-capture',A+'/p.jpg'),await file(G2,'project-evidence',`${X}/../${A}/r.pdf`)],[false,false,false]);
v=await view(G2,g2.id);assert.deepEqual(v.documents,[]);assert.deepEqual(v.photos,[]);
// Another company's safety label cannot block this job's file; the same company's can.
await share(c.id,'document',id('e1'));
await db.exec(`insert into public.evidence(project_id,evidence_type,title,storage_path,created_by) values('${X}','safety_report','Plant','${A}/r.pdf','${EVIL}');insert into public.field_submissions(project_id,submitted_by,submission_type,storage_path) values('${X}','${EVIL}','incident','${A}/r.pdf')`);
assert.equal(await file(CLIENT,'project-evidence',A+'/r.pdf'),true);
await db.exec(`insert into public.evidence(id,project_id,evidence_type,title,storage_path,created_by) values('${id('f4')}','${B}','safety_report','Real','${A}/r.pdf','${OWNER}')`);
assert.equal(await file(CLIENT,'project-evidence',A+'/r.pdf'),false);await db.exec(`delete from public.evidence where id='${id('f4')}'`);
// A shared Field Capture file opens from its own bucket only.
await db.exec(`insert into public.evidence(id,project_id,evidence_type,title,storage_path,source_system,created_by) values('${id('f5')}','${A}','photo','Cap','${A}/cap.jpg','field_capture','${OWNER}')`);
await share(c.id,'document',id('f5'));assert.deepEqual([await file(CLIENT,'field-capture',A+'/cap.jpg'),await file(CLIENT,'project-evidence',A+'/cap.jpg')],[true,false]);
assert.equal((await view(CLIENT,c.id)).documents.find(d=>d.id===id('f5')).bucket,'field-capture');
// A sub sees only their trade, never money.
await assert.rejects(()=>invite(OWNER,'s@example.invalid','sub','basics'),/project_guests_sub/);
await assert.rejects(()=>invite(OWNER,'s@example.invalid','sub','custom',['contract'],'Electrical'),/project_guests_sub/);
const s=await invite(OWNER,'s@example.invalid','sub','money',null,' electrical ');await accept(SUB,s.token);
v=await view(SUB,s.id);assert.deepEqual(v.schedule.map(x=>x.name),['Wire']);assert.equal('contract' in v,false);assert.deepEqual(v.change_orders,[]);
assert.equal((await as(SUB,()=>q('select * from public.my_guest_jobs()'))).length,1);
// Taken away: everything stops at once.
for(const u of [PM,SUB])await assert.rejects(()=>as(u,()=>q('select public.revoke_guest($1)',[c.id])),/not be found/);
await as(OWNER,()=>q('select public.revoke_guest($1)',[c.id]));
await assert.rejects(()=>view(CLIENT,c.id),/not shared/);assert.equal(await file(CLIENT,'field-capture',A+'/p.jpg'),false);
await assert.rejects(()=>as(OWNER,()=>q(`insert into public.project_guests(project_id,email,kind,level) values('${A}','z@z.zz','client','money')`)),/permission/);
console.log('outsiders in the database: ok');
