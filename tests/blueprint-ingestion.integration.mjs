// Blueprint ingestion in the database: who may read and add plan sets, sheets and files, that a set's company and a
// sheet's job come from the database and not the caller, and that syncing twice never makes a second sheet.
import assert from 'node:assert/strict';
import {fullSchemaDb} from './helpers/full-schema-db.mjs';
const db=await fullSchemaDb();
const q=async(s,a=[])=>(await db.query(s,a)).rows;
const id=x=>'00000000-0000-4000-8000-0000000000'+x,[OWNER,VIEWER,OTHER]=['c1','c2','c4'].map(id),[A,B,C]=['b1','b2','b3'].map(id),[ORG1,ORG2]=['a1','a2'].map(id);
await db.exec(`insert into auth.users(id,email) values('${OWNER}','o@example.invalid'),('${VIEWER}','v@example.invalid'),('${OTHER}','x@example.invalid');
insert into public.organizations(id,name,created_by) values('${ORG1}','One','${OWNER}'),('${ORG2}','Two','${OTHER}');
insert into public.organization_members(organization_id,user_id,role) values('${ORG1}','${OWNER}','owner'),('${ORG1}','${VIEWER}','viewer'),('${ORG2}','${OTHER}','owner');
insert into public.projects(id,organization_id,name,created_by) values('${A}','${ORG1}','A','${OWNER}'),('${B}','${ORG1}','B','${OWNER}'),('${C}','${ORG2}','C','${OTHER}');`);
const as=async(user,fn,role='authenticated')=>{await db.exec(`select set_config('request.jwt.claim.sub','${user}',false);set role ${role}`);
 try{return await fn();}finally{await db.exec(`reset role;select set_config('request.jwt.claim.sub','',false)`);}};
const addSet=(who,project,extra={})=>as(who,()=>q(`insert into public.blueprint_sets(id,project_id,organization_id,source_provider,external_set_id,name,file_format,raw_file_path)
 values(coalesce($1,gen_random_uuid()),$2,$3,$4,$5,'Permit set','pdf',null)`,[extra.id??null,project,extra.org??ORG1,extra.provider??'upload',extra.ext??null]));
const SET=id('d1');
// The owner adds a set; the company is the job's, whatever the caller sent.
await addSet(OWNER,A,{id:SET,org:ORG2});
let s=(await q('select * from public.blueprint_sets where id=$1',[SET]))[0];
assert.equal(s.organization_id,ORG1,'the company comes from the job');assert.equal(s.status,'pending');assert.equal(s.created_by,OWNER);
// A viewer cannot add or read plan sets; another company sees nothing and cannot add to this job.
await assert.rejects(()=>addSet(VIEWER,A),/row-level security/);await assert.rejects(()=>addSet(OTHER,A,{org:ORG2}),/row-level security/);
for(const who of [VIEWER,OTHER])assert.equal((await as(who,()=>q('select id from public.blueprint_sets'))).length,0);
assert.equal((await as(OWNER,()=>q('select id from public.blueprint_sets'))).length,1);
await assert.rejects(()=>as(OWNER,()=>q('select 1 from public.blueprint_sets'),'anon'),/permission denied/);
// A set stays on its job; another company cannot change or remove it.
await assert.rejects(()=>as(OWNER,()=>q('update public.blueprint_sets set project_id=$2 where id=$1',[SET,B])),/stays on its job/);
await as(OTHER,()=>q(`update public.blueprint_sets set status='failed' where id=$1`,[SET]));await as(OTHER,()=>q('delete from public.blueprint_sets where id=$1',[SET]));
assert.equal((await q('select status from public.blueprint_sets where id=$1',[SET]))[0].status,'pending');
await as(OWNER,()=>q(`update public.blueprint_sets set status='processing',processing_started_at=now() where id=$1`,[SET]));
assert.ok((await q('select updated_at>=created_at ok from public.blueprint_sets where id=$1',[SET]))[0].ok);
// Sheets take their job and source from the set, even when the caller names another job.
const addSheet=(who,page,extra={})=>as(who,()=>q(`insert into public.blueprint_sheets(set_id,project_id,source_provider,page_number,external_sheet_id,revision,sheet_number,file_format,raw_file_path)
 values($1,$2,'procore',$3,$4,$5,$6,'pdf',$7) on conflict (set_id,page_number) do nothing returning *`,[extra.set??SET,extra.project??C,page,extra.ext??null,extra.rev??'','Page '+page,extra.path??`${A}/${extra.set??SET}/sheets/${extra.ext??page}.pdf`]));
let sh=(await addSheet(OWNER,1))[0];assert.equal(sh.project_id,A);assert.equal(sh.source_provider,'upload');assert.equal(sh.discipline,'Other');assert.equal(sh.title_block_status,'pending');
assert.equal((await addSheet(OWNER,1)).length,0,'the same page twice is one sheet');
await assert.rejects(()=>addSheet(VIEWER,2),/row-level security/);await assert.rejects(()=>addSheet(OTHER,2),/row-level security/);
assert.equal((await as(OTHER,()=>q('select id from public.blueprint_sheets'))).length,0);
// Another company cannot hang a sheet on this set by naming its own job.
await addSet(OTHER,C,{id:id('d2'),org:ORG2});await assert.rejects(()=>addSheet(OTHER,5,{project:C}),/row-level security/);
await assert.rejects(()=>as(OWNER,()=>q('update public.blueprint_sheets set set_id=$2 where id=$1',[sh.id,id('d2')])),/stays in its plan set/);
// Syncing the same outside package or sheet twice is refused; a new revision is a new sheet.
const P=id('d3');await addSet(OWNER,A,{id:P,provider:'procore',ext:'pkg-1'});await assert.rejects(()=>addSet(OWNER,A,{provider:'procore',ext:'pkg-1'}),/uq_blueprint_sets_external/);
await addSheet(OWNER,null,{set:P,ext:'dr-9',rev:'Rev 1'});await assert.rejects(()=>addSheet(OWNER,null,{set:P,ext:'dr-9',rev:'Rev 1'}),/uq_blueprint_sheets_external/);
assert.equal((await addSheet(OWNER,null,{set:P,ext:'dr-9',rev:'Rev 2'})).length,1);
// Deleting a set takes its sheets.
await as(OWNER,()=>q('delete from public.blueprint_sets where id=$1',[P]));assert.equal((await q('select count(*)::int n from public.blueprint_sheets where set_id=$1',[P]))[0].n,0);
// Files: under the job's own folder, for people who may upload documents there.
const b=(await q(`select public,file_size_limit from storage.buckets where id='project-plans'`))[0];assert.equal(b.public,false);assert.equal(Number(b.file_size_limit),200*1024*1024);
const put=(who,name)=>as(who,()=>q(`insert into storage.objects(bucket_id,name) values('project-plans',$1)`,[name]));
await put(OWNER,`${A}/${SET}/source.pdf`);await assert.rejects(()=>put(VIEWER,`${A}/${SET}/sheets/0001.pdf`),/row-level security/);
await assert.rejects(()=>put(OTHER,`${A}/${SET}/sheets/0001.pdf`),/row-level security/);await assert.rejects(()=>put(OWNER,`${C}/x/source.pdf`),/row-level security/);
const see=who=>as(who,()=>q(`select name from storage.objects where bucket_id='project-plans'`));
assert.equal((await see(OWNER)).length,1);assert.equal((await see(VIEWER)).length,0);assert.equal((await see(OTHER)).length,0);
// File paths stay inside the set's own folder: nobody can point a set or a sheet at another job's, or another set's, file.
const setPath=(who,path)=>as(who,()=>q('update public.blueprint_sets set raw_file_path=$2 where id=$1',[SET,path]));
await setPath(OWNER,`${A}/${SET}/source.pdf`);
for(const bad of [`${C}/${id('d2')}/source.pdf`,`${A}/${id('d9')}/source.pdf`,`${A}/${SET}/source.dwg`,`${A}/${SET}/../${id('d9')}/source.pdf`,'x'])await assert.rejects(()=>setPath(OWNER,bad),/kept in its own folder/,bad);
await assert.rejects(()=>as(OWNER,()=>q(`insert into public.blueprint_sets(project_id,source_provider,name,file_format,raw_file_path) values($1,'upload','n','pdf',$2)`,[A,`${C}/${id('d2')}/source.pdf`])),/kept in its own folder/);
const sheetPathTo=(col,path)=>as(OWNER,()=>q(`update public.blueprint_sheets set ${col}=$2 where id=$1`,[sh.id,path]));
for(const col of ['raw_file_path','web_viewable_path'])for(const bad of [`${C}/${id('d2')}/sheets/0001.pdf`,`${A}/${id('d9')}/sheets/0001.pdf`,`${A}/${SET}/../x.pdf`,`${A}/${SET}/sheets/../../${id('d9')}/source.pdf`,`${A}/${SET}/`,`${A}/${SET}//a.pdf`,'x'])await assert.rejects(()=>sheetPathTo(col,bad),/kept in its plan set's folder/,col+' '+bad);
await assert.rejects(()=>addSheet(OWNER,9,{path:`${C}/${id('d2')}/sheets/0009.pdf`}),/kept in its plan set's folder/);
await sheetPathTo('web_viewable_path',`${A}/${SET}/sheets/0001.pdf`);await sheetPathTo('web_viewable_path',null);await sheetPathTo('raw_file_path',`${A}/${SET}/source.dwg`);
// Removing files: only people who may upload documents to that job.
const drop=who=>as(who,()=>q(`delete from storage.objects where bucket_id='project-plans' returning name`));
assert.equal((await drop(VIEWER)).length,0);assert.equal((await drop(OTHER)).length,0);assert.equal((await see(OWNER)).length,1,'still there');
assert.equal((await drop(OWNER)).length,1);
// Correcting a sheet by hand: uploaders may, others change nothing.
const fix=who=>as(who,()=>q(`update public.blueprint_sheets set sheet_number='A-101',sheet_title='First Floor Plan',discipline='Architectural' where id=$1 returning id`,[sh.id]));
assert.equal((await fix(VIEWER)).length,0);assert.equal((await fix(OTHER)).length,0);assert.equal((await fix(OWNER)).length,1);
console.log('PASS blueprint ingestion in the database: access, company and job set by the database, no duplicate sheets, files');
