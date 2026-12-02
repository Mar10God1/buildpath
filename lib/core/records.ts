// Adapted from LifePath lib/entry-records.ts @ f664ba8
// `records` is the shared index: one row per job-level record (event, activity, change order, daily log, document)
// or company-level record (person, company). It holds only what every record has (kind, title, dates, visibility,
// scores); the record itself lives in its own table and is the source of truth. Triggers keep the index in step
// (private.sync_record), and nothing in the app writes to it.
//
// A reader that needs more than the index holds names the source columns it uses, per source table, and gets them
// fresh on `source` through withRecordSources. Nothing is copied into the index to go stale.
import {RECORD_SOURCES} from "./field-locks";

export type RecordSource=typeof RECORD_SOURCES[number];
export type RecordKind="event"|"activity"|"change_order"|"daily_log"|"document"|"person"|"company";
export const RECORD_KINDS:Record<RecordSource,RecordKind>={
 project_events:"event",project_activities:"activity",change_orders:"change_order",daily_logs:"daily_log",evidence:"document",people:"person",companies:"company",
};
/** The type names relationships and evidence_links use for each table (private.record_entity_type). */
const ENTITY_TYPES:Record<RecordSource,string>={
 project_events:"project_event",project_activities:"project_activity",change_orders:"change_order",daily_logs:"daily_log",evidence:"evidence",people:"person",companies:"company",
};
export const entityTypeFor=(table:RecordSource):string=>ENTITY_TYPES[table];
/** The table a link's type name means, or null for a type the index does not hold (private.record_source_table). */
export function sourceTableFor(entityType:string):RecordSource|null{
 if((RECORD_SOURCES as readonly string[]).includes(entityType))return entityType as RecordSource;
 if(entityType==="event")return "project_events";
 if(entityType==="activity")return "project_activities";
 if(entityType==="document")return "evidence";
 const hit=(Object.keys(ENTITY_TYPES) as RecordSource[]).find(t=>ENTITY_TYPES[t]===entityType);
 return hit||null;
}

export type RecordRow={
 id:string;project_id:string|null;organization_id:string|null;kind:RecordKind;source_table:RecordSource;source_id:string;
 title:string;start_at:string|null;end_at:string|null;date_precision:string;visibility:"standard"|"safety";
 confidence_scores:Record<string,unknown>|null;merged_into_id:string|null;
};
export const RECORD_COLUMNS="id,project_id,organization_id,kind,source_table,source_id,title,start_at,end_at,date_precision,visibility,confidence_scores,merged_into_id";

/** For each source table a reader uses: the columns it reads, comma separated ("amount,status"), or "*". */
export type RecordFields=Partial<Record<RecordSource,string>>;
type Indexed={source_table?:unknown;source_id?:unknown};
type Sourced<T>=T&{source?:Record<string,unknown>};

const CHUNK=150;
const sources=new Set<string>(RECORD_SOURCES);
const cols=(list:string)=>[...new Set(list.split(",").map(c=>c.trim()).filter(Boolean))];

/**
 * Put each index row's record fields on `source`, read from the record's own table under the caller's own access.
 * `fields` names, per source table, the columns this reader uses. A row whose table is not named, or whose record
 * the caller cannot read, gets no `source`. Rows are changed in place and returned.
 */
export async function withRecordSources<T extends Indexed>(s:any,rows:T[]|null|undefined,fields:RecordFields):Promise<Sourced<T>[]>{
 const list=(rows||[]).filter(r=>r&&typeof r==="object") as Sourced<T>[];
 if(!list.length)return list;
 const tables=(Object.keys(fields) as RecordSource[]).filter(t=>sources.has(t)&&list.some(r=>r.source_table===t&&r.source_id));
 const loaded=new Map<string,Map<string,Record<string,unknown>>>();
 await Promise.all(tables.map(async table=>{
  const wanted=cols(fields[table]||""),ids=[...new Set(list.filter(r=>r.source_table===table&&r.source_id).map(r=>String(r.source_id)))];
  const select=wanted.includes("*")?"*":["id",...wanted.filter(c=>c!=="id")].join(",");
  const found=new Map<string,Record<string,unknown>>();
  for(let i=0;i<ids.length;i+=CHUNK){
   const {data,error}=await s.from(table).select(select).in("id",ids.slice(i,i+CHUNK));
   if(error)throw new Error("Could not load "+table.replace(/_/g," ")+".");
   for(const r of data||[])found.set(String(r.id),r);
  }
  loaded.set(table,found);
 }));
 for(const row of list){
  const source=loaded.get(String(row.source_table||""))?.get(String(row.source_id||""));
  if(source)row.source=source;
 }
 return list;
}

/** One index row with its record fields, or null. */
export async function withRecordSource<T extends Indexed>(s:any,row:T|null|undefined,fields:RecordFields){
 return row?(await withRecordSources(s,[row],fields))[0]:null;
}

/** The index row for one record, or null when the caller cannot see it. */
export async function recordFor(s:any,table:RecordSource,id:string):Promise<RecordRow|null>{
 const {data,error}=await s.from("records").select(RECORD_COLUMNS).eq("source_table",table).eq("source_id",id).maybeSingle();
 if(error)throw new Error("Could not load that record.");
 return data||null;
}
