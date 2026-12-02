// Adapted from LifePath lib/record-duplicates.ts @ f664ba8
// Which people, companies and timeline events are the same thing entered twice. "Obvious" groups merge on their own
// (with Unmerge); the rest are only suggested.
export type DuplicateTable="people"|"companies"|"project_events";
export type DuplicateRow=Record<string,unknown>&{id:string};
export type DuplicateGroup={table:DuplicateTable;rows:DuplicateRow[];reason:string;obvious:boolean};

const text=(v:unknown)=>String(v??"").trim();
export const duplicateName=(v:unknown)=>String(v??"").normalize("NFKC").trim().toLocaleLowerCase().replace(/['’]/g,"").replace(/&/g," and ").replace(/[\p{P}\s]+/gu," ").trim();

const FORMS:Record<string,string>={llc:"llc",inc:"corp",incorporated:"corp",corp:"corp",corporation:"corp",ltd:"ltd",limited:"ltd",lp:"lp",llp:"llp",pllc:"pllc",pc:"pc"};
const WORDS:Record<string,string>={electrical:"electric",electricians:"electric",electrician:"electric",plumbers:"plumbing",plumber:"plumbing",roofers:"roofing",roofer:"roofing",painters:"painting",painter:"painting",
 contractors:"contracting",contractor:"contracting",builders:"building",builder:"building",services:"service",bros:"brothers",constr:"construction",const:"construction",mech:"mechanical",intl:"international"};
/** "ABC Electric" and "ABC Electrical LLC" share the key "abc electric"; the legal form is kept apart. */
export function companyKey(name:unknown):{key:string;form:string}{
 let words=duplicateName(String(name??"").replace(/\b([a-z])\.(?=[a-z]\b\.?)/gi,"$1")).split(" ").filter(Boolean),form="";
 while(words.length>1){
  const last=words[words.length-1];
  if(FORMS[last]){form=form||FORMS[last];words=words.slice(0,-1);}
  else if(last==="co"||last==="company")words=words.slice(0,-1);
  else break;
 }
 if(words[0]==="the"&&words.length>1)words=words.slice(1);
 return {key:words.map(w=>WORDS[w]||w).join(" "),form};
}
const fullName=(r:DuplicateRow)=>duplicateName(text(r.first_name)+" "+text(r.last_name));
const email=(r:DuplicateRow)=>text(r.email).toLowerCase();
const phone=(r:DuplicateRow)=>{const d=text(r.phone).replace(/\D/g,"");return d.length===11&&d[0]==="1"?d.slice(1):d.length>=10?d:"";};
const agree=(a:string,b:string)=>!a||!b||a===b;
const GENERIC_TYPE=new Set(["","other","vendor"]);
const typesFit=(a:string,b:string)=>a===b||GENERIC_TYPE.has(a)||GENERIC_TYPE.has(b);
const day=(v:unknown)=>text(v).slice(0,10);

/** Why two rows look like one, and whether that is beyond doubt. Null when they don't. */
export function duplicateMatch(table:DuplicateTable,a:DuplicateRow,b:DuplicateRow):{reason:string;obvious:boolean}|null{
 if(table==="companies"){
  const x=companyKey(a.name),y=companyKey(b.name);
  if(!x.key||x.key!==y.key)return null;
  return {reason:duplicateName(a.name)===duplicateName(b.name)?"Same company name":"Same company name written two ways",obvious:agree(x.form,y.form)&&typesFit(text(a.company_type),text(b.company_type))};
 }
 if(table==="people"){
  const an=fullName(a),bn=fullName(b),ae=email(a),be=email(b),ap=phone(a),bp=phone(b);
  const full=(n:string)=>n.includes(" "),short=!!an&&!!bn&&an!==bn&&(!full(an)&&bn.startsWith(an+" ")||!full(bn)&&an.startsWith(bn+" "));
  const named=!an||!bn||an===bn||short,clash=!agree(ae,be)||!agree(ap,bp)||!agree(text(a.company_id),text(b.company_id));
  if(ae&&ae===be)return {reason:"Same email",obvious:named&&agree(ap,bp)};
  if(!an||!bn)return null;
  if(an!==bn)return short&&!clash&&text(a.company_id)&&a.company_id===b.company_id?{reason:"A first name and a full name at the same company",obvious:false}:null;
  if(!full(an))return null;
  if(ap&&ap===bp)return {reason:"Same name and phone",obvious:!clash};
  if(text(a.company_id)&&a.company_id===b.company_id)return {reason:"Same name at the same company",obvious:!clash};
  return clash?null:{reason:"Same name",obvious:false};
 }
 const at=duplicateName(a.title),bt=duplicateName(b.title);
 if(!at||at!==bt||text(a.project_id)!==text(b.project_id)||text(a.event_type)!==text(b.event_type))return null;
 if(!day(a.start_at)||day(a.start_at)!==day(b.start_at))return null;
 const same=(k:string)=>agree(text(a[k]),text(b[k]));
 const exact=duplicateName(a.description)===duplicateName(b.description)||!text(a.description)||!text(b.description);
 return {reason:"Same event on the same day",obvious:text(a.event_type)!=="meeting"&&exact&&agree(day(a.end_at),day(b.end_at))&&same("cost_impact")&&same("schedule_impact_days")&&same("status")&&text(a.date_precision)===text(b.date_precision)};
}
const pairKey=(a:string,b:string)=>[a,b].sort().join("|");
/** `apart`: groups a person kept apart or unmerged (record_merge_history.record_ids). */
export function duplicateGroups(table:DuplicateTable,rows:readonly DuplicateRow[],apart:readonly string[][]=[]):DuplicateGroup[]{
 const no=new Set<string>();for(const g of apart)for(let i=0;i<g.length;i++)for(let j=i+1;j<g.length;j++)no.add(pairKey(g[i],g[j]));
 const keys=(r:DuplicateRow)=>table==="companies"?[companyKey(r.name).key]:table==="people"?[email(r)&&"e:"+email(r),"n:"+duplicateName(r.first_name).split(" ")[0]]:[duplicateName(r.title)+"|"+day(r.start_at)];
 const buckets=new Map<string,DuplicateRow[]>();
 for(const r of rows)for(const k of keys(r))if(k)buckets.set(k,[...(buckets.get(k)||[]),r]);
 const used=new Set<string>(),out:DuplicateGroup[]=[];
 // Obvious groups first, so an uncertain match never keeps a copy from its certain one.
 for(const want of [true,false])for(const list of buckets.values())for(const a of list){
  if(used.has(a.id))continue;
  const group=[a];let reason="";
  for(const b of list){
   if(b.id===a.id||used.has(b.id)||group.some(g=>g.id===b.id))continue;
   const m=group.map(g=>no.has(pairKey(g.id,b.id))?null:duplicateMatch(table,g,b));
   if(m.every(x=>x&&(!want||x.obvious))){group.push(b);reason=reason||m[0]!.reason;}
  }
  if(group.length<2)continue;
  group.forEach(g=>used.add(g.id));
  out.push({table,rows:group,reason,obvious:want});
 }
 return out;
}
/** The copy to keep: one with locked fields, then the most filled in, then the oldest. */
export function duplicateKeeper(rows:readonly DuplicateRow[],locked:ReadonlySet<string>=new Set()):DuplicateRow{
 const filled=(r:DuplicateRow)=>Object.values(r).filter(v=>v!==null&&v!=="").length;
 return [...rows].sort((a,b)=>Number(locked.has(b.id))-Number(locked.has(a.id))||filled(b)-filled(a)||text(a.created_at).localeCompare(text(b.created_at))||a.id.localeCompare(b.id))[0];
}
/** A saved record this new one repeats, for "use the existing one?". */
export function existingMatch(table:DuplicateTable,draft:Record<string,unknown>,rows:readonly DuplicateRow[]):{row:DuplicateRow;obvious:boolean;reason:string}|null{
 let maybe:{row:DuplicateRow;obvious:boolean;reason:string}|null=null;
 for(const row of rows){
  const m=duplicateMatch(table,{...draft,id:""},row);
  if(m?.obvious)return {row,...m};
  if(m&&!maybe)maybe={row,...m};
 }
 return maybe;
}
