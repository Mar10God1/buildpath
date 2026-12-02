// Core Phase 7 in the database: an import runs as the person, is all or nothing, never deletes, and can be undone.
import assert from 'node:assert/strict';
import {fullSchemaDb} from './helpers/full-schema-db.mjs';
import {SHEETS,editable} from '../lib/core/spreadsheet-roundtrip.ts';
const db=await fullSchemaDb();
const q=async(s,a=[])=>(await db.query(s,a)).rows,one=async(s,a=[])=>Object.values((await db.query(s,a)).rows[0]??{})[0];
const id=x=>'00000000-0000-4000-8000-0000000000'+x,[OWNER,MEM,OUT]=['c1','c2','c4'].map(id),[A,B]=['b1','b2'].map(id),ORG=id('a1');
await db.exec(`insert into auth.users(id,email) values('${OWNER}','o@example.invalid'),('${MEM}','p@example.invalid'),('${OUT}','x@example.invalid');
insert into public.organizations(id,name,created_by) values('${ORG}','One','${OWNER}'),('${id('a2')}','Two','${OUT}');
insert into public.organization_members(organization_id,user_id,role) values('${ORG}','${OWNER}','owner'),('${ORG}','${MEM}','member'),('${id('a2')}','${OUT}','owner');
insert into public.projects(id,organization_id,name,city,created_by) values('${A}','${ORG}','A','Austin','${OWNER}'),('${B}','${ORG}','B',null,'${OWNER}');`);
const as=async(u,fn)=>{await db.exec(`select set_config('request.jwt.claim.sub','${u}',false),set_config('buildpath.writer','',false);set role authenticated`);
 try{return await fn();}finally{await db.exec(`reset role;select set_config('request.jwt.claim.sub','',false),set_config('buildpath.writer','',false)`);}};
const ins=(t,o)=>as(OWNER,()=>one(`insert into public.${t}(${Object.keys(o)}) values(${Object.keys(o).map((_,i)=>'$'+(i+1))}) returning id`,Object.values(o)));
const run=(u,p,o,c)=>as(u,()=>one('select public.apply_spreadsheet_import($1,$2,$3,$4,$5)',[p,o,'spreadsheet','f.xlsx',JSON.stringify(c)]));
const undo=(u,i)=>as(u,()=>one('select public.undo_spreadsheet_import($1)',[i]));
const val=(t,c,i)=>one(`select ${c} from public.${t} where id=$1`,[i]);

// The two lists of columns an import may write agree.
for(const s of SHEETS)assert.deepEqual((await one('select private.spreadsheet_columns($1)',[s.table])).sort(),editable(s).map(f=>f.key).sort(),s.table);
assert.equal(await one(`select private.spreadsheet_columns('organizations')`),null);

// Fill, change, add, then undo all of it.
const act=await ins('project_activities',{project_id:A,name:'Frame',planned_start:'2026-01-01',planned_finish:'2026-01-05'});
let r=await run(OWNER,A,null,[{table:'projects',id:A,set:{state:'TX',original_budget:500},was:{state:null,original_budget:null}},
 {table:'project_activities',id:act,set:{percent_complete:50},was:{percent_complete:0},confirmed:['percent_complete']},
 {table:'project_activities',id:null,set:{name:'Roof',planned_start:'2026-02-01',planned_finish:'2026-02-02'}},
 {table:'project_events',id:null,set:{title:'Pour',event_type:'project',start_at:'2026-03-02T12:00:00Z'}}]);
assert.equal(r.changed,4);assert.equal(await val('projects','state',A),'TX');assert.equal(await val('project_activities','percent_complete',act),50);
let u=await undo(OWNER,r.import);assert.deepEqual(u,{undone:4,kept:0});
assert.equal(await val('projects','state',A),null);assert.equal(await val('project_activities','percent_complete',act),0);
assert.equal(await one('select count(*)::int from public.project_activities'),1);assert.equal(await one('select count(*)::int from public.project_events'),0);
await assert.rejects(()=>undo(OWNER,r.import),/already/);

// Changed since the preview, or not named in the preview: left alone.
r=await run(OWNER,A,null,[{table:'projects',id:A,set:{city:'X'},was:{city:'Dallas'}},{table:'projects',id:A,set:{name:'X'}}]);
assert.deepEqual([r.changed,r.skipped,r.import],[0,2,null]);
// Changed since the import: Undo keeps the newer value.
r=await run(OWNER,A,null,[{table:'projects',id:A,set:{city:'Dallas',state:'TX'},was:{city:'Austin',state:null},confirmed:['city']}]);
await as(OWNER,()=>q(`update public.projects set city='Waco' where id=$1`,[A]));
assert.deepEqual(await undo(OWNER,r.import),{undone:1,kept:0});
assert.deepEqual([await val('projects','city',A),await val('projects','state',A)],['Waco',null]);

// 9s: an unticked one is kept by the gate, a ticked one is the person's own edit, and Undo restores its score.
const co=await ins('companies',{organization_id:ORG,name:'ABC'});
const score=()=>one(`select confidence_scores->'name'->>'s' from public.companies where id=$1`,[co]),first=await score();
r=await run(OWNER,null,ORG,[{table:'companies',id:co,set:{name:'ABD'},was:{name:'ABC'}}]);
assert.equal(await val('companies','name',co),'ABC');assert.equal(r.changed,0);
r=await run(OWNER,null,ORG,[{table:'companies',id:co,set:{name:'ABD'},was:{name:'ABC'},confirmed:['name']}]);
assert.equal(await val('companies','name',co),'ABD');
await undo(OWNER,r.import);assert.equal(await val('companies','name',co),'ABC');assert.equal(await score(),first);
// A fill on a scored table is logged as automatic, with its source.
r=await run(OWNER,null,ORG,[{table:'companies',id:co,set:{company_type:'sub'},was:{company_type:null}}]);
assert.equal(await one(`select source from public.automation_log where record_id=$1 and kind='companies.update' order by created_at desc limit 1`,[co]),'spreadsheet');
await undo(OWNER,r.import);

// A company added by an import that someone has since used stays.
r=await run(OWNER,null,ORG,[{table:'companies',id:null,set:{name:'NewCo'}}]);
const added=await one(`select id from public.companies where name='NewCo'`);
const person=await ins('people',{organization_id:ORG,first_name:'Dana',company_id:added});
assert.deepEqual(await undo(OWNER,r.import),{undone:0,kept:1});assert.ok(await val('companies','name',added));
await as(OWNER,()=>q('delete from public.people where id=$1',[person]));
assert.deepEqual(await undo(OWNER,r.import),{undone:1,kept:0});assert.equal(await val('companies','name',added),undefined);

// A company added by an import that someone has since locked stays, with its lock.
r=await run(OWNER,null,ORG,[{table:'companies',id:null,set:{name:'LockCo'}}]);
const lockCo=await one(`select id from public.companies where name='LockCo'`);
await as(OWNER,()=>q(`insert into public.locked_fields(organization_id,source_table,source_id,field,locked_by) values($1,'companies',$2,'legal_name',$3)`,[ORG,lockCo,OWNER]));
assert.deepEqual(await undo(OWNER,r.import),{undone:0,kept:1});assert.equal(await one(`select count(*)::int from public.locked_fields where source_id=$1`,[lockCo]),1);
// Undo holds each record while it compares it.
assert.match(await one(`select pg_get_functiondef('public.undo_spreadsheet_import(uuid)'::regprocedure)`),/where id=\$1 for update/);
// Ticking only one of two dates cannot leave the end before the start; other edits to such a row still save.
const dated=await ins('project_events',{project_id:A,title:'Dated',event_type:'milestone',start_at:'2026-03-01T12:00:00Z',end_at:'2026-03-05T12:00:00Z'});
const startWas=await val('project_events','start_at',dated);
await assert.rejects(()=>run(OWNER,A,null,[{table:'project_events',id:dated,set:{start_at:'2026-04-01T12:00:00Z'},was:{start_at:'2026-03-01T12:00:00Z'},confirmed:['start_at']}]),/end date would be before/);
assert.deepEqual(await val('project_events','start_at',dated),startWas);
await assert.rejects(()=>run(OWNER,A,null,[{table:'project_events',id:null,set:{title:'R',event_type:'milestone',start_at:'2026-02-03T12:00:00Z',end_at:'2026-02-02T12:00:00Z'}}]),/end date would be before/);
assert.equal((await run(OWNER,A,null,[{table:'project_events',id:dated,set:{title:'Dated 2'},was:{title:'Dated'},confirmed:['title']}])).changed,1);
// Undo leaves a record alone when putting one date back would reverse it beside a date edited since.
const moved=await ins('project_events',{project_id:A,title:'Moved',event_type:'milestone',start_at:'2026-05-10T12:00:00Z',end_at:'2026-05-20T12:00:00Z'});
r=await run(OWNER,A,null,[{table:'project_events',id:moved,set:{start_at:'2026-05-01T12:00:00Z'},was:{start_at:'2026-05-10T12:00:00Z'},confirmed:['start_at']}]);assert.equal(r.changed,1);
const imported=await val('project_events','start_at',moved);
await as(OWNER,()=>q(`update public.project_events set end_at='2026-05-05T12:00:00Z' where id=$1`,[moved]));
assert.deepEqual(await undo(OWNER,r.import),{undone:0,kept:1});assert.deepEqual(await val('project_events','start_at',moved),imported);
await as(OWNER,()=>q(`update public.project_events set end_at='2026-05-20T12:00:00Z' where id=$1`,[moved]));
assert.deepEqual(await undo(OWNER,r.import),{undone:1,kept:0});
// Locked: the whole import is refused when a ticked value is locked.
await as(OWNER,()=>q(`insert into public.locked_fields(project_id,source_table,source_id,field,locked_by) values($1,'projects',$1,'contract_value',$2)`,[A,OWNER]));
await assert.rejects(()=>run(OWNER,A,null,[{table:'projects',id:A,set:{original_budget:9,state:'OK'},was:{original_budget:null,state:null},confirmed:['original_budget','state']}]),/locked/i);
assert.deepEqual([await val('projects','original_budget',A),await val('projects','state',A)],[null,null]);
// Sent change orders.
const c=await ins('change_orders',{project_id:A,number:1,title:'T',status:'sent'});
r=await run(OWNER,A,null,[{table:'change_orders',id:c,set:{amount:1},was:{amount:null}}]);assert.equal(r.skipped,1);assert.equal(await val('change_orders','amount',c),null);

// Other columns, tables, jobs and people.
for(const bad of [{table:'projects',id:A,set:{organization_id:id('a2')},was:{organization_id:ORG}},{table:'vendor_profiles',id:null,set:{legal_name:'x'}},{table:'organizations',id:ORG,set:{name:'x'},was:{name:'One'}},{table:'projects',id:null,set:{name:'x'}},{table:'projects',id:A,set:{}}])
 await assert.rejects(()=>run(OWNER,A,null,[bad]),/not valid|cannot be added/);
await assert.rejects(()=>run(OWNER,A,ORG,[]),/not valid/);
r=await run(OWNER,A,null,[{table:'projects',id:B,set:{city:'X'},was:{city:null}}]);assert.equal(r.skipped,1);assert.equal(await val('projects','city',B),null);
for(const who of [MEM,OUT]){
 const x=await run(who,A,null,[{table:'projects',id:A,set:{state:'ZZ'},was:{state:null}}]).catch(e=>e);assert.ok(x instanceof Error||x.changed===0);
 await assert.rejects(()=>run(who,A,null,[{table:'project_activities',id:null,set:{name:'R',planned_start:'2026-02-01',planned_finish:'2026-02-02'}}]));
}
assert.equal(await val('projects','state',A),null);
// One bad row stops the whole file.
await assert.rejects(()=>run(OWNER,A,null,[{table:'projects',id:A,set:{state:'TX'},was:{state:null}},{table:'project_activities',id:act,set:{percent_complete:500},was:{percent_complete:0}}]));
assert.equal(await val('projects','state',A),null);
// An import belongs to the person who ran it, and cannot be rewritten.
r=await run(OWNER,A,null,[{table:'projects',id:A,set:{state:'TX'},was:{state:null}}]);
for(const who of [MEM,OUT]){assert.equal((await as(who,()=>q('select id from public.spreadsheet_imports'))).length,0);await assert.rejects(()=>undo(who,r.import),/not be found/);}
await assert.rejects(()=>as(OWNER,()=>q(`update public.spreadsheet_imports set changes='[]'`)),/permission/);
await assert.rejects(()=>as(OWNER,()=>q(`delete from public.spreadsheet_imports`)),/permission/);
await assert.rejects(async()=>{await db.exec('set role anon');try{await q('select public.undo_spreadsheet_import($1)',[r.import]);}finally{await db.exec('reset role');}},/permission/);
console.log('spreadsheet imports in the database: ok');
await db.close?.();
