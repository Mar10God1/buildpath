// Adapted from LifePath lib/spreadsheet-roundtrip.ts @ f664ba8
// The rules for a spreadsheet that goes out and comes back. No database and no Excel here, so they can be tested alone.
//  - every field gets a column, even when nothing is filled in yet
//  - an import never deletes: a cleared cell keeps the saved value
//  - a locked field never changes; replacing a value scored 9 or higher, or one changed since the export, starts unticked
//  - each approval names the value it replaces, so a value that changed after the preview is not overwritten
import {lockedColumns} from "./field-locks";

export type FieldKind="text"|"long"|"date"|"number"|"choice";
export type SheetField={key:string;label:string;kind:FieldKind;choices?:readonly string[];readOnly?:boolean;/** The scored field in confidence_scores; defaults to key. */score?:string;whole?:boolean;min?:number;max?:number};
export type SheetKey="job"|"schedule"|"timeline"|"change_orders"|"daily_logs"|"companies"|"people"|"vendors";
export type SheetConfig={key:SheetKey;label:string;table:string;scope:"self"|"project"|"organization";canAdd:boolean;required:readonly string[][];
 ranges?:readonly [string,string][];fields:readonly SheetField[];title:(v:Record<string,string>)=>string};

export const ROUNDTRIP_VERSION=1,ID_HEADER="BuildPath ID",CHECK_HEADER="Row check",MAX_ROWS_PER_SHEET=2000,MAX_ROWS_TOTAL=8000;
const f=(key:string,label:string,kind:FieldKind="text",o:Partial<SheetField>={}):SheetField=>({key,label,kind,...o});
const ro=(key:string,label:string,kind:FieldKind="text")=>f(key,label,kind,{readOnly:true});

// A vendor's tax ID and payment details are left out on purpose: a spreadsheet is easily forwarded.
export const SHEETS:readonly SheetConfig[]=[
 {key:"job",label:"Job",table:"projects",scope:"self",canAdd:false,required:[],ranges:[["baseline_start","target_finish"]],title:v=>v.name||"Job",
  fields:[f("name","Job name"),f("address","Address"),f("city","City"),f("state","State"),f("project_type","Job type"),f("baseline_start","Start date","date"),f("target_finish","End date","date"),f("original_budget","Contract value","number"),ro("project_stage","Stage"),ro("status","Status")]},
 {key:"schedule",label:"Schedule",table:"project_activities",scope:"project",canAdd:true,required:[["name"],["planned_start"],["planned_finish"]],ranges:[["planned_start","planned_finish"],["actual_start","actual_finish"]],title:v=>v.name||"Schedule item",
  fields:[f("name","Activity"),f("trade","Trade"),f("planned_start","Planned start","date"),f("planned_finish","Planned finish","date"),f("actual_start","Actual start","date"),f("actual_finish","Actual finish","date"),f("percent_complete","Percent complete","number",{whole:true,min:0,max:100}),f("notes","Notes","long")]},
 {key:"timeline",label:"Timeline",table:"project_events",scope:"project",canAdd:true,required:[["title"],["event_type"]],ranges:[["start_at","end_at"]],title:v=>v.title||"Timeline item",
  fields:[f("title","Title"),f("event_type","Type"),f("start_at","Date","date",{score:"start"}),f("end_at","End date","date",{score:"end"}),f("description","Description","long"),f("cost_impact","Cost impact","number"),f("schedule_impact_days","Schedule impact (days)","number",{whole:true}),ro("status","Status")]},
 {key:"change_orders",label:"Change orders",table:"change_orders",scope:"project",canAdd:false,required:[],title:v=>v.title||"Change order",
  fields:[ro("number","Number","number"),f("title","Title"),f("description","Description","long"),f("reason","Reason","long"),f("amount","Amount","number"),f("schedule_impact_days","Schedule impact (days)","number",{whole:true}),f("requested_by","Requested by"),ro("status","Status"),ro("decided_at","Decided","date")]},
 {key:"daily_logs",label:"Daily logs",table:"daily_logs",scope:"project",canAdd:false,required:[],title:v=>v.log_date||"Daily log",
  fields:[ro("log_date","Date","date"),...(["summary","work_completed","deliveries","issues","safety","weather","open_items"] as const).map(k=>f(k,k.charAt(0).toUpperCase()+k.slice(1).replace("_"," "),"long")),ro("status","Status")]},
 {key:"companies",label:"Companies",table:"companies",scope:"organization",canAdd:true,required:[["name"]],title:v=>v.name||"Company",fields:[f("name","Name"),f("company_type","Type")]},
 {key:"people",label:"People",table:"people",scope:"organization",canAdd:true,required:[["first_name","last_name"]],title:v=>[v.first_name,v.last_name].filter(Boolean).join(" ")||"Person",
  fields:[f("first_name","First name"),f("last_name","Last name"),f("title","Title"),f("email","Email"),f("phone","Phone"),ro("company","Company")]},
 {key:"vendors",label:"Vendors",table:"vendor_profiles",scope:"organization",canAdd:false,required:[],title:v=>v.legal_name||"Vendor",
  fields:[f("legal_name","Legal name"),f("dba_name","Doing business as"),f("vendor_type","Type"),f("contact_name","Contact"),f("contact_email","Contact email"),f("contact_phone","Contact phone"),f("notes","Notes","long"),ro("compliance_status","Compliance")]},
];
export const sheetByLabel=(l:string)=>SHEETS.find(s=>s.label.toLowerCase()===l.trim().toLowerCase());
export const editable=(s:SheetConfig)=>s.fields.filter(x=>!x.readOnly);

/** Small stable hash, the same on the server and in tests. */
export function fingerprint(value:string){
 let a=0x811c9dc5,b=0x01000193^0x5bd1e995;
 for(let i=0;i<value.length;i++){const c=value.charCodeAt(i);a=Math.imul(a^c,0x01000193)>>>0;b=Math.imul(b^c,0x5bd1e995)>>>0;b^=b>>>13;}
 return a.toString(16).padStart(8,"0")+(b>>>0).toString(16).padStart(8,"0");
}
export const rowFingerprint=(s:SheetConfig,v:Record<string,string>,only?:readonly string[])=>fingerprint(s.key+"\u0001"+editable(s).filter(x=>!only||only.includes(x.key)).map(x=>v[x.key]??"").join("\u0001"));

const validDate=(v:string)=>/^\d{4}-\d{2}-\d{2}$/.test(v)&&!Number.isNaN(Date.parse(v))&&new Date(v+"T00:00:00Z").toISOString().slice(0,10)===v;
/** One cell, from the database or the sheet, as the text the plan compares. */
export function normalizeCell(field:SheetField,value:unknown):string{
 if(value===null||value===undefined)return "";
 if(value instanceof Date)return Number.isNaN(+value)?"":value.toISOString().slice(0,10);
 if(typeof value==="object")return "";
 let v=String(value).replace(/\r\n?/g,"\n").trim();
 if(field.kind!=="long")v=v.replace(/\s+/g," ");
 if(field.kind==="date"&&/^\d{4}-\d{2}-\d{2}[T ]/.test(v))v=v.slice(0,10);
 if(field.kind==="number"){
  const n=/^\(.*\)$/.test(v)?"-"+v.slice(1,-1):v,plain=n.replace(/[$\s]/g,"");
  const bare=/^-?\d{1,3}(,\d{3})+(\.\d+)?$/.test(plain)?plain.replace(/,/g,""):plain;
  if(/^-?\d+(\.\d+)?$/.test(bare))v=String(Number(bare));
 }
 return v;
}
export const recordValues=(s:SheetConfig,row:Record<string,unknown>)=>Object.fromEntries(s.fields.map(x=>[x.key,normalizeCell(x,row[x.key])]));

export function fieldProblem(x:SheetField,v:string):string|null{
 if(!v||x.readOnly)return null;
 const limit=x.kind==="long"?10000:500;
 if(v.length>limit)return `${x.label} is longer than ${limit.toLocaleString("en-US")} characters.`;
 if(x.kind==="date"&&!validDate(v))return `${x.label} must be a real date written YYYY-MM-DD.`;
 if(x.kind==="choice"&&x.choices&&!x.choices.includes(v))return `${x.label} must be one of: ${x.choices.join(", ")}.`;
 if(x.kind==="number"){
  if(!/^-?\d+(\.\d+)?$/.test(v)||!Number.isFinite(Number(v))||Math.abs(Number(v))>1e12)return `${x.label} must be a number.`;
  if(x.whole&&!Number.isInteger(Number(v)))return `${x.label} must be a whole number.`;
  if((x.min!==undefined&&Number(v)<x.min)||(x.max!==undefined&&Number(v)>x.max))return `${x.label} must be from ${x.min} to ${x.max}.`;
 }
 return null;
}
export function rowProblems(s:SheetConfig,v:Record<string,string>,isNew:boolean):string[]{
 const out=s.fields.map(x=>fieldProblem(x,v[x.key]||"")).filter((p):p is string=>!!p),by=(k:string)=>s.fields.find(x=>x.key===k)!;
 if(isNew)for(const g of s.required)if(!g.some(k=>v[k]))out.push(`Add ${g.map(k=>by(k).label).join(" or ")}.`);
 for(const [a,b] of s.ranges||[])if(validDate(v[a]||"")&&validDate(v[b]||"")&&v[b]<v[a])out.push(`${by(b).label} is before ${by(a).label.toLowerCase()}.`);
 return out;
}

export type UploadedRow={rowNumber:number;id:string;check:string;values:Record<string,string>;provided:readonly string[]};
export type SavedRecord={values:Record<string,string>;confirmed:ReadonlySet<string>;locked:ReadonlySet<string>;raw:Record<string,unknown>};
export type FieldChange={key:string;field:string;label:string;kind:"fill"|"overwrite";from:string;to:string;confirmed:boolean;selected:boolean};
export type RowPlan={key:string;sheet:SheetKey;rowNumber:number;id:string|null;title:string;status:"new"|"update"|"unchanged"|"error"|"missing";
 changes:FieldChange[];values:Record<string,string>|null;selected:boolean;errors:string[];notes:string[];changedSinceExport:boolean};
export type SheetPlan={key:SheetKey;label:string;rows:RowPlan[]};

/** A spreadsheet scores 6: replacing anything at 6 or higher (so every 9 and 10) waits for a person's tick, and is then saved as theirs. */
export const ASK_FROM=6;
const SCORED=new Set(["project_events","change_orders","daily_logs","people","companies"]);
/** What the plan needs to know about a saved row: its values, which are 9 or higher, and which are locked. */
export function savedRecord(s:SheetConfig,row:Record<string,unknown>,locks:Iterable<string>=[]):SavedRecord{
 const scores=(row.confidence_scores&&typeof row.confidence_scores==="object"?row.confidence_scores:{}) as Record<string,{s?:number}>;
 const locked=lockedColumns(s.table,locks);
 // Sent or approved change orders and finished logs stay as they are.
 if((s.table==="change_orders"||s.table==="daily_logs")&&row.status!=="draft")for(const x of s.fields)locked.add(x.key);
 const confirmed=s.fields.filter(x=>{const own=scores[x.score||x.key]??scores["*"];return own?Number(own.s)>=ASK_FROM:!SCORED.has(s.table);});
 // A table with no scores holds what the team typed, so it counts as confirmed.
 return {values:recordValues(s,row),confirmed:new Set(confirmed.map(x=>x.key)),locked:new Set(s.fields.filter(x=>locked.has(x.key)).map(x=>x.key)),raw:row};
}

const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function planSheet(s:SheetConfig,uploaded:readonly UploadedRow[],saved:ReadonlyMap<string,SavedRecord>):SheetPlan{
 const rows:RowPlan[]=[],seen=new Set<string>();
 for(const up of uploaded){
  const values=Object.fromEntries(s.fields.map(x=>[x.key,normalizeCell(x,up.values[x.key])])),id=up.id.trim().toLowerCase();
  const base={sheet:s.key,rowNumber:up.rowNumber,title:s.title(values),id:id||null,values:null,selected:false,changes:[] as FieldChange[],errors:[] as string[],notes:[] as string[],changedSinceExport:false};
  const bad=(status:"error"|"missing",text:string)=>rows.push({...base,key:["x",s.key,up.rowNumber].join("|"),status,[status==="error"?"errors":"notes"]:[text]});
  if(!id){
   const own=Object.fromEntries(editable(s).map(x=>[x.key,values[x.key]]));
   if(!Object.values(own).some(Boolean))continue;
   if(!s.canAdd){bad("error",`New rows can't be added on the ${s.label} tab. Add them in BuildPath first.`);continue;}
   const errors=rowProblems(s,own,true);
   rows.push({...base,key:["n",s.key,up.rowNumber,fingerprint(JSON.stringify(own))].join("|"),status:errors.length?"error":"new",values:own,selected:!errors.length,errors});
   continue;
  }
  if(!uuid.test(id)){bad("error","The hidden BuildPath ID on this row was changed. Clear it to add the row as new, or copy it back from a fresh export.");continue;}
  if(seen.has(id)){bad("error","This row repeats a BuildPath ID from an earlier row. Clear it to add a copy as new.");continue;}
  seen.add(id);
  const cur=saved.get(id);
  if(!cur){bad("missing","Not found here. It may have been deleted or merged since the export, or it belongs to another job. This row is skipped.");continue;}
  const changed=!up.check||(up.check!==rowFingerprint(s,cur.values)&&up.check!==rowFingerprint(s,cur.values,up.provided));
  const notes=!up.check?["The hidden row check is missing, so BuildPath can't tell if this changed after the export. Its changes start unticked."]
   :changed?["This was changed in BuildPath after the export. Its changes start unticked."]:[];
  const proposed={...cur.values},changes:FieldChange[]=[];
  for(const x of s.fields){
   const to=values[x.key],from=cur.values[x.key]||"";
   if(!up.provided.includes(x.key)||to===from)continue;
   if(x.readOnly){notes.push(`${x.label} can't be changed from a spreadsheet.`);continue;}
   if(cur.locked.has(x.key)){notes.push(`${x.label} is locked or final, so it stays as it is.`);continue;}
   if(!to){notes.push(`${x.label} is blank in the sheet; the saved value is kept.`);continue;}
   proposed[x.key]=to;
   const kind=from?"overwrite":"fill",confirmed=kind==="overwrite"&&cur.confirmed.has(x.key);
   changes.push({key:["c",s.key,id,x.key,fingerprint(from),fingerprint(to)].join("|"),field:x.key,label:x.label,kind,from,to,confirmed,selected:!changed&&!confirmed});
  }
  const errors=changes.length?rowProblems(s,proposed,false):[];
  if(errors.length)for(const c of changes)c.selected=false;
  rows.push({...base,key:["u",s.key,id].join("|"),status:errors.length?"error":changes.length?"update":"unchanged",changes,errors,notes,changedSinceExport:changed,selected:changes.some(c=>c.selected)});
 }
 return {key:s.key,label:s.label,rows};
}

// Timeline dates are timestamps; noon keeps the day the same across US time zones.
const typed=(x:SheetField,v:string):unknown=>x.score&&x.kind==="date"?v+"T12:00:00Z":x.kind==="number"?Number(v):x.key==="email"||x.key==="contact_email"?v.toLowerCase():v;
/** Columns for the approved changes only. Anything the sheet may not write is dropped even if asked for. */
export function editColumns(s:SheetConfig,approved:readonly {field:string;to:string}[]):Record<string,unknown>{
 return Object.fromEntries(approved.flatMap(c=>{const x=editable(s).find(y=>y.key===c.field);return x&&c.to?[[x.key,typed(x,c.to)]]:[];}));
}
export const newRowColumns=(s:SheetConfig,v:Record<string,string>)=>editColumns(s,editable(s).map(x=>({field:x.key,to:v[x.key]})));
