// Adapted from LifePath lib/import-matching.ts @ f664ba8
// Buildertrend and JobTread export files: which tab each list belongs to, which heading is which field, and which saved
// record each row already is. Blanks are filled; replacing a saved value always starts unticked.
import {editable,normalizeCell,planSheet,rowFingerprint,type SavedRecord,type SheetConfig,type SheetKey,type SheetPlan,type UploadedRow} from "./spreadsheet-roundtrip";

const key=(v:unknown)=>String(v??"").toLowerCase().replace(/[^a-z0-9]+/g," ").trim();
const SUFFIX=/\b(inc|incorporated|llc|ltd|limited|corp|corporation|co|company|the)\b/g;
export const matchName=(v:unknown)=>String(v??"").normalize("NFKD").replace(/[̀-ͯ]/g,"").toLowerCase().replace(/&/g," and ").replace(/[^a-z0-9 ]+/g," ").replace(SUFFIX," ").replace(/\s+/g," ").trim();

type Columns=Record<string,readonly string[]>;
// Headings people see in either product's lists, by our field. `need`: at least one heading from every group.
const LISTS:{sheet:SheetKey;need:readonly string[][];cols:Columns}[]=[
 {sheet:"change_orders",need:[["number"],["title","amount"]],cols:{number:["change order","co","co number","change order number","change order id","custom id"],title:["title","change order title","name"],description:["description","scope"],amount:["owner price","price","total","amount","total price"],requested_by:["requested by"],schedule_impact_days:["days added","schedule impact"]}},
 {sheet:"daily_logs",need:[["log_date"],["work_completed","weather"]],cols:{log_date:["log date","date"],work_completed:["notes","log notes","daily log notes","work completed"],weather:["weather","weather conditions","weather notes"],summary:["title","summary"],safety:["safety"],issues:["issues","delays"],deliveries:["deliveries","materials delivered"]}},
 {sheet:"schedule",need:[["name"],["planned_start"],["planned_finish"]],cols:{name:["schedule item","title","task","task name","name","activity"],trade:["trade","phase","assigned to","assignees"],planned_start:["start","start date","planned start"],planned_finish:["end","end date","finish","finish date","due date","planned finish"],percent_complete:["complete","progress","percent complete"],notes:["notes","description"]}},
 {sheet:"people",need:[["first_name","last_name"],["email","phone"]],cols:{first_name:["first name"],last_name:["last name"],title:["title","job title","role"],email:["email","email address","primary email"],phone:["phone","cell","mobile","cell phone","phone number"]}},
 {sheet:"companies",need:[["name"]],cols:{name:["company","company name","vendor","vendor name","sub vendor","subcontractor","account name"],company_type:["type","trade","division","vendor type"]}},
];
/** The list a tab holds, and where its headings are (exports often start with a title row or two). */
export function detectList(rows:readonly unknown[][],allowed:readonly SheetConfig[]):{config:SheetConfig;header:number;cols:Map<string,number>}|null{
 for(let h=0;h<Math.min(rows.length,8);h++){
  const heads=rows[h].map(key);
  for(const list of LISTS){
   const config=allowed.find(s=>s.key===list.sheet);if(!config)continue;
   const cols=new Map<string,number>();
   for(const [field,names] of Object.entries(list.cols))for(const n of names){const i=heads.indexOf(n);if(i>=0&&![...cols.values()].includes(i)){cols.set(field,i);break;}}
   if(list.need.every(g=>g.some(f=>cols.has(f))))return {config,header:h,cols};
  }
 }
 return null;
}
const day=(v:unknown)=>{
 if(v instanceof Date||typeof v==="number")return v;
 const s=String(v??"").trim(),m=/^(?:[A-Za-z]{3,9},?\s+)?(\d{1,2})\/(\d{1,2})\/(\d{4}|\d{2})\b/.exec(s);
 if(m)return `${m[3].length===2?"20"+m[3]:m[3]}-${m[1].padStart(2,"0")}-${m[2].padStart(2,"0")}`;
 const w=/^([A-Za-z]{3})[a-z]*\.? (\d{1,2}),? (\d{4})/.exec(s.replace(/^[A-Za-z]+, /,""));
 const mon=w?["jan","feb","mar","apr","may","jun","jul","aug","sep","oct","nov","dec"].indexOf(w[1].toLowerCase()):-1;
 return w&&mon>=0?`${w[3]}-${String(mon+1).padStart(2,"0")}-${w[2].padStart(2,"0")}`:s;
};
function cell(config:SheetConfig,field:string,raw:unknown):string{
 const f=config.fields.find(x=>x.key===field)!;
 let v:unknown=raw;
 if(f.kind==="date"){v=day(raw);if(typeof v==="number")v=v>20000&&v<80000?new Date(Math.round((v-25569)*86400000)):"";}
 if(field==="percent_complete"){const s=String(raw??"").trim();v=typeof raw==="number"&&raw>0&&raw<1?Math.round(raw*100):s.replace(/\s*%$/,"");if(/^\d+\.\d+$/.test(String(v)))v=Math.round(Number(v));}
 if(field==="number")v=/(\d+)\s*$/.exec(String(raw??""))?.[1].replace(/^0+(?=\d)/,"")??"";
 return normalizeCell(f,v);
}
/** What a row is recognized by. Two saved records that share one are ambiguous and never matched. */
function identities(config:SheetConfig,v:Record<string,string>):string[]{
 switch(config.key){
  case "change_orders":return v.number?["n:"+v.number]:[];
  case "daily_logs":return v.log_date?["d:"+v.log_date]:[];
  case "people":return [v.email?"e:"+v.email.toLowerCase():"",v.first_name&&v.last_name?"p:"+key(v.first_name+" "+v.last_name):""].filter(Boolean);
  case "companies":{const n=matchName(v.name);return n?["c:"+n]:[];}
  case "schedule":return v.name?["s:"+key(v.name)]:[];
  default:return [];
 }
}
export function planExport(rows:readonly unknown[][],found:NonNullable<ReturnType<typeof detectList>>,saved:ReadonlyMap<string,SavedRecord>):SheetPlan{
 const {config,header,cols}=found,index=new Map<string,Set<string>>();
 for(const [id,r] of saved)for(const k of identities(config,r.values))index.set(k,(index.get(k)||new Set()).add(id));
 const provided=[...cols.keys()],uploaded:UploadedRow[]=[],ambiguous:SheetPlan["rows"]=[],seen=new Set<string>();
 rows.slice(header+1).forEach((row,i)=>{
  const values=Object.fromEntries(provided.map(f=>[f,cell(config,f,row[cols.get(f)!])])),rowNumber=header+2+i;
  if(!Object.values(values).some(Boolean))return;
  const ids=identities(config,values);
  let hit:Set<string>|undefined;for(const k of ids){hit=index.get(k);if(hit)break;}
  const skip=(note:string)=>ambiguous.push({key:`x|${config.key}|${rowNumber}`,sheet:config.key,rowNumber,id:null,title:config.title(values),status:"missing",changes:[],values:null,selected:false,errors:[],notes:[note],changedSinceExport:false});
  if(hit&&hit.size>1)return skip("More than one saved record matches this row, so it was skipped. Merge the duplicates first.");
  const id=hit?[...hit][0]:"";
  const once=id||ids[0];
  if(!once)return skip("This row has nothing to recognize it by, so it was skipped.");
  if(seen.has(once))return skip("This repeats an earlier row, so it was skipped.");
  seen.add(once);
  if(!id&&!config.canAdd)return skip(`No saved record matches this row. Add it in BuildPath first.`);
  const cur=id?saved.get(id)!:null;
  // Fields used only to recognize the row are never offered as changes.
  const own=cur?provided.filter(f=>editable(config).some(x=>x.key===f)&&!(config.key==="companies"&&f==="name")&&!(config.key==="schedule"&&f==="name")):provided;
  uploaded.push({rowNumber,id,check:cur?rowFingerprint(config,cur.values):"",values,provided:own});
 });
 const plan=planSheet(config,uploaded,saved);
 for(const r of plan.rows){for(const c of r.changes)if(c.kind==="overwrite")c.selected=false;r.selected=r.status==="new"||r.changes.some(c=>c.selected);}
 return {...plan,rows:[...plan.rows,...ambiguous].sort((a,b)=>a.rowNumber-b.rowNumber)};
}
