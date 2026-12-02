// Adapted from LifePath lib/record-auto-merge.ts @ f664ba8
// Merges obvious duplicates as the signed-in person. The database checks access, refuses anything a person unmerged
// or kept apart, saves the before and after, and writes the log entry with its Undo.
import {duplicateGroups,duplicateKeeper,type DuplicateGroup,type DuplicateRow,type DuplicateTable} from "./record-duplicates";

type Db=any;
const COLUMNS:Record<DuplicateTable,string>={
 people:"id,first_name,last_name,email,phone,title,company_id,created_at",
 companies:"id,name,company_type,created_at",
 project_events:"id,project_id,event_type,title,description,start_at,end_at,date_precision,status,cost_impact,schedule_impact_days,created_at",
};
const PAGE=1000;
async function all(s:Db,table:DuplicateTable,scope:string):Promise<DuplicateRow[]>{
 const out:DuplicateRow[]=[],col=table==="project_events"?"project_id":"organization_id";
 for(let i=0;;i+=PAGE){
  const {data,error}=await s.from(table).select(COLUMNS[table]).eq(col,scope).order("id").range(i,i+PAGE-1);
  if(error)throw Error(error.message);
  out.push(...(data||[]));
  if((data||[]).length<PAGE)return out;
 }
}
/** Every likely duplicate in one job's events, or one company's people and companies. */
export async function findDuplicates(s:Db,table:DuplicateTable,scope:string):Promise<DuplicateGroup[]>{
 const rows=await all(s,table,scope);
 const {data,error}=await s.from("record_merge_history").select("record_ids,undone_at,kept_apart").eq(table==="project_events"?"project_id":"organization_id",scope).eq("source_table",table);
 if(error)throw Error(error.message);
 return duplicateGroups(table,rows,((data||[]) as {record_ids:string[];undone_at:string|null;kept_apart:boolean}[]).filter(h=>h.undone_at||h.kept_apart).map(h=>h.record_ids));
}
export async function mergeGroup(s:Db,g:DuplicateGroup,automatic:boolean):Promise<string|null>{
 const ids=g.rows.map(r=>r.id);
 const {data:locks}=await s.from("locked_fields").select("source_id").eq("source_table",g.table).in("source_id",ids);
 const locked=new Set(((locks||[]) as {source_id:string}[]).map(l=>l.source_id));
 if(automatic&&locked.size>1)return null;
 const keep=duplicateKeeper(g.rows,locked).id;
 const {data,error}=await s.rpc("merge_records",{p_table:g.table,p_keep:keep,p_others:ids.filter(i=>i!==keep),p_automatic:automatic,p_reason:g.reason});
 if(error)throw Error(error.message);
 return data??null;
}
/** Merges what is beyond doubt. Companies first, so two people at one company meet. Returns how many groups merged. */
export async function autoMerge(s:Db,{organizationId,projectId}:{organizationId?:string|null;projectId?:string|null}):Promise<number>{
 let n=0;
 const todo:[DuplicateTable,string|null|undefined][]=[["companies",organizationId],["people",organizationId],["project_events",projectId]];
 for(const [table,scope] of todo){
  if(!scope)continue;
  try{
   for(const g of await findDuplicates(s,table,scope))if(g.obvious)try{if(await mergeGroup(s,g,true))n++;}catch{/* no access, locked or changed meanwhile: it stays as it is */}
  }catch{/* not visible to this person */}
 }
 return n;
}
