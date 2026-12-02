// Core Phase 6 in the database: AI limits, the on/off setting, the nightly jobs and "what changed".
import assert from 'node:assert/strict';
import {fullSchemaDb} from './helpers/full-schema-db.mjs';
import {AI_DAILY_LIMITS,MONTHLY_CAPS_CENTS,AI_COST_CENTS,ACCOUNT_MONTHLY_CENTS} from '../lib/core/spending-limits.ts';
const db=await fullSchemaDb();
const q=async(s,a=[])=>(await db.query(s,a)).rows,one=async(s,a=[])=>Object.values((await db.query(s,a)).rows[0]??{})[0];
const id=x=>'00000000-0000-4000-8000-0000000000'+x,[OWNER,PM,OUT]=['c1','c2','c4'].map(id),[A,B]=['b1','b2'].map(id),ORG=id('a1');
await db.exec(`insert into auth.users(id,email) values('${OWNER}','o@example.invalid'),('${PM}','p@example.invalid'),('${OUT}','x@example.invalid');
insert into public.organizations(id,name,created_by) values('${ORG}','One','${OWNER}'),('${id('a2')}','Two','${OUT}');
insert into public.organization_members(organization_id,user_id,role) values('${ORG}','${OWNER}','owner'),('${ORG}','${PM}','member'),('${id('a2')}','${OUT}','owner');
insert into public.projects(id,organization_id,name,created_by) values('${A}','${ORG}','A','${OWNER}'),('${B}','${ORG}','B','${OWNER}');
insert into public.project_access_grants(project_id,user_id,role) values('${A}','${PM}','project_manager');`);
const as=async(user,fn,role='authenticated')=>{await db.exec(`select set_config('request.jwt.claim.sub','${user}',false),set_config('buildpath.writer','',false);set role ${role}`);
 try{return await fn();}finally{await db.exec(`reset role;select set_config('request.jwt.claim.sub','',false),set_config('buildpath.writer','',false)`);}};
const use=(u,f)=>as(u,()=>one('select public.use_ai($1)',[f])),status=u=>as(u,()=>one('select public.ai_status()'));

// The database's numbers are the config file's numbers.
const map=async s=>Object.fromEntries((await q(s)).map(r=>[r.k,Number(r.v)]));
assert.deepEqual(await map('select feature k,uses v from private.ai_daily_limits'),{...AI_DAILY_LIMITS});
assert.deepEqual(await map('select service k,monthly_cents v from private.spend_caps'),{...MONTHLY_CAPS_CENTS});
assert.deepEqual(await map(`select replace(unit,'ai:','') k,cents v from private.spend_unit_costs`),{...AI_COST_CENTS});

assert.deepEqual(await map('select service k,account_cents v from private.spend_caps where account_cents is not null'),{...ACCOUNT_MONTHLY_CENTS});

// Counting, the daily limit (the last use is allowed, the next is not), and refusals cost nothing.
assert.deepEqual(await use(PM,'text'),{allowed:true});
assert.equal((await status(PM)).today.text.used,1);
assert.equal((await status(OWNER)).today.text.used,0,'never anyone else\'s use');
// Raised here so the daily limit is what stops it; the account's share is tested below.
await q('update private.spend_caps set account_cents=100000 where account_cents is not null');
await q('update private.ai_usage set uses=$1 where user_id=$2',[AI_DAILY_LIMITS.text-1,PM]);
assert.equal((await use(PM,'text')).allowed,true);
const spent=await one('select cents from private.spend_usage');
assert.deepEqual(await use(PM,'text'),{allowed:false,reason:'daily',limit:AI_DAILY_LIMITS.text});
assert.equal(await one('select cents from private.spend_usage'),spent);
assert.equal((await use(PM,'vision')).allowed,true,'each feature has its own limit');
assert.equal((await use(OUT,'text')).allowed,true,'each account has its own limit');
await assert.rejects(()=>use(PM,'nonsense'),/Unknown AI feature/);
await assert.rejects(()=>as('',()=>q(`select public.use_ai('text')`)),/sign in/);
await assert.rejects(()=>as('',()=>q(`select public.use_ai('text')`),'anon'),/permission/);

// Off: nothing runs or is counted. Only for that person, and only they may change it.
await as(PM,()=>q('insert into public.user_settings(user_id,ai_enabled) values($1,false)',[PM]));
assert.deepEqual(await use(PM,'documents'),{allowed:false,reason:'off'});
assert.equal((await status(PM)).enabled,false);assert.equal((await status(OUT)).enabled,true);
await as(OUT,()=>q('update public.user_settings set ai_enabled=true'));
assert.equal((await status(PM)).enabled,false);
assert.equal((await as(OUT,()=>q('select * from public.user_settings'))).length,0);
await assert.rejects(()=>as(OUT,()=>q('insert into public.user_settings(user_id) values($1)',[OWNER])),/row-level security/);
await as(PM,()=>q('update public.user_settings set ai_enabled=true'));

// One account cannot use up the month for everyone, whatever it claims.
await q('update private.spend_caps set account_cents=$1 where account_cents is not null',[ACCOUNT_MONTHLY_CENTS.ai]);
const HOG=id('c6');await db.exec(`insert into auth.users(id,email) values('${HOG}','h@example.invalid')`);
let got=0,last;for(let i=0;i<AI_DAILY_LIMITS.vision;i++){last=await use(HOG,'vision');if(!last.allowed)break;got++;}
assert.equal(got,Math.floor(ACCOUNT_MONTHLY_CENTS.ai/AI_COST_CENTS.vision));assert.equal(last.reason,'account');
assert.equal((await use(HOG,'text')).reason,'account','across features');
assert.equal((await use(OUT,'vision')).allowed,true,'others go on');

// The owner has no daily limit but is still held to the monthly cap.
await q(`insert into private.account_roles values($1,'owner')`,[OWNER]);
await q(`insert into private.ai_usage values($1,(now() at time zone 'America/Chicago')::date,'text',9999)`,[OWNER]);
assert.equal((await use(OWNER,'text')).allowed,true);assert.equal((await status(OWNER)).unlimited,true);
await q(`update private.spend_usage set cents=$1`,[MONTHLY_CAPS_CENTS.ai-AI_COST_CENTS.text]);
assert.equal((await use(OWNER,'vision')).reason,'paused','a use that would pass the cap is refused');
assert.equal((await status(OWNER)).paused,false);
assert.equal((await use(OWNER,'text')).allowed,true,'up to the cap exactly');
for(const u of [OWNER,OUT]){assert.equal((await use(u,'text')).reason,'paused');assert.equal((await status(u)).paused,true);}

// Nobody reads or writes the private tables, or runs the nightly jobs, through the API.
for(const t of ['account_roles','ai_daily_limits','spend_caps','spend_unit_costs','ai_usage','spend_usage','job_runs'])
 for(const role of ['anon','authenticated','service_role'])await assert.rejects(()=>as(OWNER,()=>q(`select * from private.${t}`),role),/permission denied/);
for(const f of ['nightly','nightly_duplicates','requeue_extractions'])
 for(const role of ['anon','authenticated','service_role'])await assert.rejects(()=>as(OWNER,()=>q(`select private.${f}()`),role),/permission denied/);

// Nightly: exact copies merge, with a log entry and Undo. Anything that differs stays.
const ins=(t,o)=>as(OWNER,()=>one(`insert into public.${t}(${Object.keys(o).join(',')}) values(${Object.keys(o).map((_,i)=>'$'+(i+1)).join(',')}) returning id`,Object.values(o)));
const co=(name,type=null)=>ins('companies',{organization_id:ORG,name,company_type:type});
await co('ABC Electric');await co('abc  electric','vendor');await co('ABC Electrical LLC');
await co('Split','vendor');await co('SPLIT','client');
const ev=o=>ins('project_events',{project_id:A,event_type:'project',title:'Pour',start_at:'2026-03-02T12:00:00Z',date_precision:'day',...o});
await ev({});await ev({description:'Slab'});
await ev({title:'Cost',cost_impact:100});await ev({title:'Cost',cost_impact:200});
await ins('project_events',{project_id:B,event_type:'project',title:'Pour',start_at:'2026-03-02T12:00:00Z',date_precision:'day'});
await ev({title:'Weekly',event_type:'meeting'});await ev({title:'Weekly',event_type:'meeting'});
await q('select private.nightly()');
const left=async t=>(await q(`select * from public.${t} where merged_into_id is null`));
assert.deepEqual((await left('companies')).map(r=>r.name.toLowerCase().replace(/\s+/g,' ')).sort(),['abc electric','abc electrical llc','split','split']);
const evs=await left('project_events');
assert.equal(evs.filter(e=>e.title==='Pour').length,2,'one per job');assert.equal(evs.find(e=>e.title==='Pour'&&e.project_id===A).description,'Slab');
assert.equal(evs.filter(e=>e.title==='Cost').length,2);assert.equal(evs.filter(e=>e.title==='Weekly').length,2);
assert.equal(await one(`select result->>'merged' from private.job_runs`),'2');
assert.equal(await one(`select count(*)::int from private.job_runs where finished_at is not null and not result ? 'merge_error'`),1);
assert.equal(await one(`select count(*)::int from public.automation_log where kind='record.merge' and undone_at is null`),2);
assert.equal(await one(`select coalesce(current_setting('request.jwt.claims',true),'')`),'','the job does not stay a service caller');
// A person's Undo holds: the next night leaves those two alone.
const hist=await one(`select id from public.record_merge_history where source_table='companies'`);
await as(OWNER,()=>q('select public.undo_record_merge($1)',[hist]));
await q('select private.nightly()');
assert.equal((await left('companies')).length,5);

// A reading that stalled over an hour ago goes back in line; nothing else does.
const upload=async(path,source)=>ins('evidence',{project_id:A,evidence_type:'document',title:'f',storage_path:path,source_system:source,created_by:OWNER});
const job=async(st,age,path=A+'/f.pdf',source='file_upload',evPath=path,by=OWNER)=>one(`insert into public.ingestion_jobs(project_id,file_name,storage_path,status,created_at,evidence_id,created_by) values('${A}','f.pdf',$2,$1,now()-$3::interval,$4,$5) returning id`,[st,path,age,await upload(evPath,source),by]);
const stuck=await job('processing','2 hours'),fresh=await job('processing','5 minutes'),done=await job('complete','2 hours'),odd=await job('processing','2 hours',B+'/f.pdf');
// Recordings, a file that is not the one uploaded, and a job someone else made for it are left alone.
const kept=[await job('processing','2 hours',A+'/a.m4a','conversation_intelligence'),await job('processing','2 hours',A+'/other.pdf','file_upload',A+'/f.pdf'),await job('processing','2 hours',A+'/f.pdf','file_upload',A+'/f.pdf',PM)];
assert.equal(await one('select private.requeue_extractions()'),1);
const st=i=>one('select status from public.ingestion_jobs where id=$1',[i]);
assert.deepEqual([await st(stuck),await st(fresh),await st(done),await st(odd)],['queued','processing','complete','processing']);

for(const k of kept)assert.equal(await st(k),'processing');

// What changed: only jobs and records the person asking may see.
const wc=u=>as(u,()=>q(`select * from public.what_changed(now()-interval '1 day')`));
// A company member sees a job unless that is turned off for them.
await q(`insert into public.project_access_grants(project_id,user_id,role,permissions) values($1,$2,'viewer','{"view_project":false,"view_timeline":false}')`,[B,PM]);
await ev({title:'Ladder injury',event_type:'safety_incident'});
const owner=await wc(OWNER),pm=await wc(PM);
const titles=r=>r.flatMap(x=>x.titles||[]);
assert.ok(titles(owner).includes('Ladder injury'));assert.ok(!titles(pm).includes('Ladder injury'),'safety records stay with people who may see them');
assert.ok(owner.some(r=>r.project_id===A)&&owner.some(r=>r.project_id===B));
assert.ok(pm.length&&pm.every(r=>r.project_id===A));
assert.equal((await wc(OUT)).length,0);
await assert.rejects(()=>as('',()=>q('select * from public.what_changed(now())'),'anon'),/permission/);
assert.equal((await as(OWNER,()=>q(`select * from public.what_changed(now()+interval '1 day')`))).length,0);
console.log('ai limits and nightly jobs: ok');
