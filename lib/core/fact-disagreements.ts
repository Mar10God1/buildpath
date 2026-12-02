// Adapted from LifePath lib/fact-disagreements.ts @ f664ba8
// Values the confidence gate refused (public.fact_disagreements, rule 7): "the client's email says the 14th, the
// schedule says the 21st". Shown on the job's Changes screen with a one-tap pick.
import {sameValue} from "./confidence-scale";
import {findingValue} from "./field-locks";

/** The columns the gate groups into each field. Mirrors private.confidence_field_key; the integration test checks
 *  the two agree. */
const FIELD_COLUMNS:Record<string,Record<string,readonly string[]>>={
 project_events:{start:["date_precision","start_at"],end:["end_at"]},
};
const SINGLE:Record<string,readonly string[]>={
 project_events:["title","description","event_type","cost_impact","schedule_impact_days"],
 change_orders:["title","description","reason","amount","schedule_impact_days","line_items","requested_by"],
 daily_logs:["log_date","summary","work_completed","deliveries","issues","safety","weather","open_items"],
 people:["first_name","last_name","email","phone","title","company_id"],
 companies:["name","company_type"],
};
export const DISAGREEMENT_TABLES=Object.keys(SINGLE);
/** The columns that make up one field of a record, or [] when the field is not one the gate scores. */
export function fieldColumns(table:string,field:string):readonly string[]{
 return FIELD_COLUMNS[table]?.[field]||(SINGLE[table]?.includes(field)?[field]:[]);
}
/** Every scored field of a table, with its columns. */
export function scoredFields(table:string):Record<string,readonly string[]>{
 return {...Object.fromEntries((SINGLE[table]||[]).map(f=>[f,[f]])),...(FIELD_COLUMNS[table]||{})};
}

const FIELD_LABELS:Record<string,string>={
 start:"Date",end:"End date",title:"Title",description:"Description",event_type:"Type",cost_impact:"Cost impact",schedule_impact_days:"Schedule impact",
 reason:"Reason",amount:"Amount",line_items:"Line items",requested_by:"Requested by",log_date:"Date",summary:"Summary",work_completed:"Work completed",
 deliveries:"Deliveries",issues:"Issues",safety:"Safety",weather:"Weather",open_items:"Open items",first_name:"First name",last_name:"Last name",
 email:"Email",phone:"Phone",company_id:"Company",name:"Name",company_type:"Type",
};
export const fieldLabel=(field:string):string=>FIELD_LABELS[field]||field.replace(/_/g," ");

export type Disagreement={id:string;source_table:string;source_id:string;field:string;stored:Record<string,unknown>;incoming:Record<string,unknown>;source:string;found_at:string};
export type DisagreementRow={id:string;source_table:string;source_id:string;field:string;stored_value:unknown;incoming_value:unknown;incoming_source:string;found_at:string;dismissed_value?:unknown;dismissed_at?:string|null};
export const DISAGREEMENT_COLUMNS="id,source_table,source_id,field,stored_value,incoming_value,incoming_source,found_at,dismissed_value,dismissed_at";

const asObject=(v:unknown):Record<string,unknown>=>v&&typeof v==="object"&&!Array.isArray(v)?v as Record<string,unknown>:{};
function pick(v:Record<string,unknown>,cols:readonly string[]){const o:Record<string,unknown>={};for(const c of cols)o[c]=v[c];return o;}

/** Only the incoming columns that belong to the field: what "Use ..." may write. */
export function disagreementPatch(table:string,field:string,incoming:unknown):Record<string,unknown>{
 const cols=fieldColumns(table,field),out:Record<string,unknown>={};
 for(const [k,v] of Object.entries(asObject(incoming)))if(cols.includes(k))out[k]=v;
 return out;
}

/**
 * A refused value is worth showing while it still applies: the field is one the gate scores and is not locked (a
 * lock has its own note), the record still holds the value that was kept, the refused value is still different, and
 * the person has not already answered this same value.
 */
export function openDisagreement(row:Record<string,unknown>|undefined,d:DisagreementRow,lockedColumns:ReadonlySet<string>|readonly string[]=[]):Disagreement|null{
 if(!row)return null;
 const cols=fieldColumns(d.source_table,d.field);if(!cols.length)return null;
 const locked=lockedColumns instanceof Set?lockedColumns:new Set(lockedColumns as readonly string[]);
 if(cols.some(c=>locked.has(c)))return null;
 const stored=asObject(d.stored_value),incoming=disagreementPatch(d.source_table,d.field,d.incoming_value);
 if(!Object.keys(incoming).length)return null;
 if(d.dismissed_at&&sameValue(d.dismissed_value,d.incoming_value))return null;
 const now=pick(row,cols);
 if(!sameValue(now,pick(stored,cols)))return null;
 if(sameValue(now,{...now,...incoming}))return null;
 return {id:d.id,source_table:d.source_table,source_id:d.source_id,field:d.field,stored:now,incoming,source:d.incoming_source,found_at:d.found_at};
}

/** "Jun 14, 2026", "$4,250", "Round Rock": the readable form of a refused or kept value. */
export function disagreementValue(field:string,v:Record<string,unknown>):string{
 if(field==="amount"||field==="cost_impact"){
  const n=Object.values(v)[0];
  return n==null||n===""?"blank":Number(n).toLocaleString("en-US",{style:"currency",currency:"USD"});
 }
 if(field==="schedule_impact_days"){const n=Object.values(v)[0];return n==null||n===""?"blank":n+(Number(n)===1?" day":" days");}
 if(field==="start"||field==="end"){const {date_precision:_p,...rest}=v;void _p;return findingValue(rest);}
 return findingValue(v);
}
