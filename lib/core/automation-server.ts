// Adapted from LifePath lib/automation-server.ts @ f664ba8
// Reading automatic changes, undoing them and remembering corrections. Works with any Supabase client that carries
// the signed-in person's own session (a route's server client or the browser's): every read and every undo step
// runs under that person's row level security. The log itself is written by the database (see lib/core/automation.ts).
import {sameValue} from './confidence-scale';
import {UNDO_ARRAY_COLUMNS,feedbackKeyFor,validUndoSteps,type AutomationEntry,type UndoStep} from './automation';

type Db=any;
export const AUTOMATION_COLUMNS='id,kind,title,detail,href,source,batch_id,record_table,record_id,created_at,undone_at,undo';

/** Remembers a correction so automation can skip the same guess next time. Never throws. */
export async function recordFeedback(s:Db,projectId:string,userId:string|null,kind:string,subjectKey:string,decision:'rejected'|'corrected'|'accepted'|'skipped',detail:Record<string,unknown>={}){
 if(!kind||!subjectKey||!projectId)return;
 try{await s.from('automation_feedback').upsert({project_id:projectId,user_id:userId,kind:kind.slice(0,60),subject_key:subjectKey.slice(0,500),decision,detail,created_at:new Date().toISOString()},{onConflict:'project_id,kind,subject_key'});}catch{}
}

/** Keys people have rejected or skipped on this job for one kind of guess. Automation must not repeat these. */
export async function rejectedKeys(s:Db,projectId:string,kind:string):Promise<Set<string>>{
 const keys=new Set<string>();
 for(let offset=0;;offset+=1000){
  const {data,error}=await s.from('automation_feedback').select('subject_key').eq('project_id',projectId).eq('kind',kind).in('decision',['rejected','skipped']).range(offset,offset+999);
  if(error)return keys;
  for(const row of data||[])keys.add(row.subject_key);
  if(!data||data.length<1000)return keys;
 }
}

/** The rows nobody has already undone on this job. Writers of suggestions pass their rows through this first. */
export async function withoutRejected<T extends Record<string,unknown>>(s:Db,projectId:string,table:string,rows:T[]):Promise<T[]>{
 if(!rows.length)return rows;
 const keys=await rejectedKeys(s,projectId,table);
 return keys.size?rows.filter(r=>!keys.has(feedbackKeyFor(table,r)||'')):rows;
}

/** Corrections for one kind on this job, newest first, for teaching guesses. */
export async function corrections(s:Db,projectId:string,kind:string,limit=200){
 const {data}=await s.from('automation_feedback').select('subject_key,detail,created_at').eq('project_id',projectId).eq('kind',kind).eq('decision','corrected').order('created_at',{ascending:false}).limit(limit);
 return (data||[]) as {subject_key:string;detail:Record<string,unknown>;created_at:string}[];
}

/** Undo puts back the confidence score a change replaced along with its value (rule 8): each undo write is marked
 * for the database's confidence gate. Inline rather than lib/core/automatic-writer.ts so this file needs no proxy. */
function asUndo<T>(b:T):T{const w=b as unknown as {setHeader?:(n:string,v:string)=>unknown};if(w&&typeof w.setHeader==='function')w.setHeader('x-buildpath-writer','undo');return b;}
const filter=(q:any,match:Record<string,unknown>)=>{for(const [k,v] of Object.entries(match))q=v===null?q.is(k,null):q.eq(k,v);return q;};

async function runStep(s:Db,step:UndoStep){
 if(step.op==='rpc'){const {error}=await asUndo(s.rpc(step.fn,step.args||{}));if(error)throw Error(error.message);return;}
 if(step.op==='insert'){const {error}=await asUndo(s.from(step.table).upsert(step.row));if(error)throw Error(error.message);return;}
 if(step.op==='array_remove'){
  if(!UNDO_ARRAY_COLUMNS[step.table]?.has(step.column))throw Error('This change cannot be undone automatically.');
  // Read the list as it is now and take out only this one value, so anything added since is kept.
  const {data,error}=await filter(s.from(step.table).select('id,'+step.column),step.match);if(error)throw Error(error.message);
  for(const row of (data||[]) as Record<string,unknown>[]){
   const list=Array.isArray(row[step.column])?row[step.column] as unknown[]:[];
   if(!list.includes(step.value))continue;
   const {error:writeError}=await asUndo(s.from(step.table).update({[step.column]:list.filter(v=>v!==step.value)})).eq('id',row.id as string);
   if(writeError)throw Error(writeError.message);
  }
  return;
 }
 // A step that changes nothing the person is allowed to change is a failed Undo, not a silent one.
 const fail=(m:string)=>Error(/^This is locked/.test(m)?m:'Could not undo that: '+m);
 const reading=step.op==='update'?[...new Set([...Object.keys(step.match),...Object.keys(step.set),...Object.keys(step.only_if||{})])].join(',')
  :[...new Set([...Object.keys(step.match),...Object.keys(step.only_if||{})])].join(',');
 const before=await filter(s.from(step.table).select(reading),step.match);
 if(before.error)throw fail(before.error.message);
 const row=(before.data||[])[0] as Record<string,unknown>|undefined;
 if(!row){
  if(step.op==='delete')return; // already gone, which is what this Undo wanted
  throw Error('That record is gone or you do not have access to it.');
 }
 for(const [k,v] of Object.entries(step.only_if||{}))if(row[k]!==v)throw Error('Someone has already acted on this (it is now '+String(row[k]??'changed').replace(/_/g,' ')+'), so it cannot be undone here.');
 const match={...step.match,...(step.only_if||{})};
 if(step.op==='delete'){
  const {data,error}=await filter(asUndo(s.from(step.table).delete()),match).select(Object.keys(step.match)[0]);
  if(error)throw fail(error.message);
  if(!(data||[]).length)throw Error('You do not have access to undo that change.');
  return;
 }
 // Anything a person has changed since keeps the person's value.
 const set=step.expect?Object.fromEntries(Object.entries(step.set).filter(([k])=>!(k in step.expect!)||sameValue(row[k],step.expect![k]))):step.set;
 if(!Object.keys(set).length)throw Error('This has been changed since, so there is nothing left to undo.');
 const {data,error}=await filter(asUndo(s.from(step.table).update(set)),match).select(reading);
 if(error)throw fail(error.message);
 const after=(data||[])[0] as Record<string,unknown>|undefined;
 if(!after)throw Error('You do not have access to undo that change.');
 // A locked field keeps its value even from an Undo.
 const held=Object.keys(set).filter(k=>!sameValue(after[k],set[k])&&sameValue(after[k],row[k]));
 if(held.length===Object.keys(set).length)throw Error('This is locked ('+held.map(k=>k.replace(/_/g,' ')).join(', ')+'). Unlock it before undoing the change.');
}

/** Reverses one automatic change (or its whole batch) and remembers the rejection. Returns how many were undone and how many had to stay. */
export async function undoAutomation(s:Db,userId:string|null,id:string,{batch=false}={}){
 const {data:first,error}=await s.from('automation_log').select('id,batch_id,project_id').eq('id',id).maybeSingle();
 if(error||!first)throw Error('That change could not be found.');
 let q=s.from('automation_log').select('id,project_id,undo,undone_at,feedback_kind,feedback_key');
 q=batch&&first.batch_id?q.eq('batch_id',first.batch_id):q.eq('id',id);
 const {data:rows,error:loadError}=await q.order('created_at',{ascending:false});
 if(loadError)throw Error('Could not load that change.');
 let undone=0;const problems:string[]=[];
 for(const row of rows||[]){
  if(row.undone_at)continue;
  if(!validUndoSteps(row.undo))throw Error('This change cannot be undone automatically.');
  try{for(const step of row.undo)await runStep(s,step);}
  catch(e){
   // One change in a batch that can no longer be undone does not hold back the rest.
   if(!batch)throw e;
   problems.push(e instanceof Error?e.message:String(e));continue;
  }
  const marked=await s.from('automation_log').update({undone_at:new Date().toISOString()}).eq('id',row.id).select('id');
  if(marked.error)throw Error('The change was reversed, but could not be marked as undone.');
  if(row.project_id&&row.feedback_kind&&row.feedback_key)await recordFeedback(s,row.project_id,userId,row.feedback_kind,row.feedback_key,'rejected',{automation_id:row.id});
  undone++;
 }
 if(!undone&&problems.length)throw Error(problems[0]);
 return {undone,kept:problems.length,reason:problems[0]||null};
}

/** Everything done automatically on a job that this person may see, newest first. */
export async function recentAutomation(s:Db,projectId:string,{limit=40,before}:{limit?:number;before?:string}={}):Promise<AutomationEntry[]>{
 let q=s.from('automation_log').select(AUTOMATION_COLUMNS).eq('project_id',projectId).order('created_at',{ascending:false}).order('id').limit(Math.min(Math.max(limit,1),200));
 if(before)q=q.lt('created_at',before);
 const {data,error}=await q;
 if(error)throw Error('Could not load recent automatic changes.');
 return ((data||[]) as (Omit<AutomationEntry,'can_undo'>&{undo:unknown})[]).map(({undo,...row})=>({...row,can_undo:!row.undone_at&&validUndoSteps(undo)&&(undo as unknown[]).length>0}));
}
