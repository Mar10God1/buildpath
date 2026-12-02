// A Field Capture row can only open a file its own submitter uploaded, inside one company.
import assert from 'node:assert/strict';
import {fullSchemaDb} from './helpers/full-schema-db.mjs';
const db=await fullSchemaDb(),id=x=>'00000000-0000-4000-8000-0000000000'+x,[O1,M1,O2]=['c1','c2','c3'].map(id),[A,A2,B]=['b1','b2','b3'].map(id);
await db.exec(`insert into auth.users(id,email) values('${O1}','a@example.invalid'),('${M1}','m@example.invalid'),('${O2}','b@example.invalid');
insert into public.organizations(id,name,created_by) values('${id('a1')}','One','${O1}'),('${id('a2')}','Two','${O2}');
insert into public.organization_members(organization_id,user_id,role) values('${id('a1')}','${O1}','owner'),('${id('a1')}','${M1}','member'),('${id('a2')}','${O2}','owner');
insert into public.projects(id,organization_id,name,created_by) values('${A}','${id('a1')}','A','${O1}'),('${A2}','${id('a1')}','A2','${O1}'),('${B}','${id('a2')}','B','${O2}');
insert into public.project_access_grants(project_id,user_id,role) values('${A}','${M1}','field');
insert into storage.objects(bucket_id,name,owner_id) values('field-capture','${A}/mine.jpg','${O1}'),('field-capture','${A}/hurt.jpg','${O1}'),('field-capture','${B}/own.jpg','${O2}');`);
const as=async(u,fn)=>{await db.exec(`select set_config('request.jwt.claim.sub','${u}',false);set role authenticated`);try{return await fn();}finally{await db.exec(`reset role;select set_config('request.jwt.claim.sub','',false)`);}};
const add=(u,p,path,by=u,type='progress')=>as(u,()=>db.query('insert into public.field_submissions(project_id,submitted_by,submission_type,storage_path) values($1,$2,$3,$4)',[p,by,type,path]));
const sees=u=>as(u,async()=>(await db.query(`select name from storage.objects where bucket_id='field-capture' order by name`)).rows.map(r=>r.name.split('/')[1]));
const set=(u,sql,path)=>as(u,()=>db.query('update public.field_submissions set '+sql+' where storage_path=$1',[path]));
await add(O1,A,A+'/mine.jpg');await add(O1,A,A+'/hurt.jpg',O1,'incident');await add(O2,B,B+'/own.jpg');await add(O1,A,null);
assert.deepEqual(await sees(O1),['hurt.jpg','mine.jpg']);assert.deepEqual(await sees(O2),['own.jpg']);
// Another company, a teammate on the job, a missing file.
for(const [u,p,path] of [[O2,B,A+'/mine.jpg'],[O1,A,B+'/own.jpg'],[M1,A,A+'/hurt.jpg'],[O1,A,A+'/none.jpg']])await assert.rejects(()=>add(u,p,path),/not uploaded by you/);
// A row cannot be re-pointed, re-signed or moved out of the company; a move inside it still opens.
for(const s of [`storage_path='${B}/own.jpg'`,`submitted_by='${M1}'`])await assert.rejects(()=>set(O1,s,A+'/mine.jpg'),/cannot be changed/);
await db.exec(`insert into public.organization_members(organization_id,user_id,role) values('${id('a2')}','${O1}','owner')`);
await assert.rejects(()=>set(O1,`project_id='${B}'`,A+'/mine.jpg'),/same company/);
await db.exec(`delete from public.organization_members where organization_id='${id('a2')}' and user_id='${O1}'`);
await set(O1,`project_id='${A2}',notes='x'`,A+'/mine.jpg');assert.deepEqual(await sees(O1),['hurt.jpg','mine.jpg']);
// A forged row already stored opens nothing.
await db.exec(`insert into public.field_submissions(project_id,submitted_by,submission_type,storage_path) values('${B}','${O2}','photo','${A}/hurt.jpg'),('${A}','${M1}','photo','${A}/hurt.jpg')`);
assert.deepEqual(await sees(O2),['own.jpg']);assert.deepEqual(await sees(M1),[]);
console.log('field file ownership: ok');
