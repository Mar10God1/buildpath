// Adapted from LifePath lib/field-locks.ts @ f664ba8
/** Locked fields: facts a manager marked as settled. Nothing changes them until they are unlocked, and the database
 *  enforces it (private.guard_locked_fields): an automatic write keeps the rest of its change and the refused value
 *  is kept in lock_findings; a person is told to unlock first. Locking needs manage_project. */

/** The tables the records index copies from (private.record_shape). */
export const RECORD_SOURCES=["project_events","project_activities","change_orders","daily_logs","evidence","people","companies"] as const;

/** Lockable fields per table, with the label people see. Mirrors private.lock_paths. */
export const LOCKABLE={
 change_orders:{amount:"Amount",approved_date:"Approved date",scope:"Scope"},
 projects:{contract_value:"Contract value",start_date:"Start date",end_date:"End date",address:"Address"},
 companies:{legal_name:"Legal name",tax_id:"Tax ID"},
} as const;
export type LockableTable=keyof typeof LOCKABLE;
export const LOCKABLE_TABLES=Object.keys(LOCKABLE) as LockableTable[];
export const isLockableTable=(t:unknown):t is LockableTable=>typeof t==="string"&&Object.prototype.hasOwnProperty.call(LOCKABLE,t);
export const isLockableField=(table:unknown,field:unknown):boolean=>isLockableTable(table)&&typeof field==="string"&&Object.prototype.hasOwnProperty.call(LOCKABLE[table],field);
export const lockLabel=(table:string,field:string):string=>isLockableTable(table)?(LOCKABLE[table] as Record<string,string>)[field]||field.replace(/_/g," "):field.replace(/_/g," ");

export type FieldLock={id:string;source_table:string;source_id:string;field:string;locked_by:string|null;locked_at:string};
export type LockFinding={id:string;source_table:string;source_id:string;field:string;locked_value:Record<string,unknown>;found_value:Record<string,unknown>;found_source:string|null;found_at:string};

const PATHS:Record<string,string[]>={
 "change_orders.amount":["amount"],
 "change_orders.approved_date":["decided_at"],
 "change_orders.scope":["title","description","line_items"],
 "projects.contract_value":["original_budget"],
 "projects.start_date":["baseline_start"],
 "projects.end_date":["target_finish"],
 "projects.address":["address","city","state"],
 "companies.legal_name":["name"],
 "companies.tax_id":[],
 // A company's lock also covers its vendor profile.
 "vendor_profiles.legal_name":["legal_name"],
 "vendor_profiles.tax_id":["ein","tax_classification"],
};
/** Mirrors private.lock_paths: the stored columns one lock protects. Null when the field cannot be locked. */
export function lockPaths(table:string,field:string):string[]|null{
 return PATHS[table+"."+field]??null;
}
/** The columns a set of locks covers (used to keep imports and automatic writers off them). */
export function lockedColumns(table:string,fields:Iterable<string>):Set<string>{
 const out=new Set<string>();
 for(const f of fields)for(const c of lockPaths(table,f)||[])out.add(c);
 return out;
}
/** The lock, if any, that covers a column. */
export function lockFor(table:string,column:string,fields:Iterable<string>):string|null{
 for(const f of fields)if((lockPaths(table,f)||[]).includes(column))return f;
 return null;
}

const MONTHS=["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
function show(v:unknown):string{
 if(v===null||v===undefined||v==="")return "blank";
 if(typeof v==="string"&&/^\d{4}-\d{2}-\d{2}/.test(v))return MONTHS[+v.slice(5,7)-1]+" "+(+v.slice(8,10))+", "+v.slice(0,4);
 if(typeof v==="number")return v.toLocaleString("en-US");
 if(Array.isArray(v))return v.length+(v.length===1?" line":" lines");
 if(typeof v==="object")return JSON.stringify(v);
 return String(v);
}
/** "$4,250" / "Round Rock": a readable version of what an automatic update wanted to put in a locked field. */
export function findingValue(values:Record<string,unknown>):string{
 const parts=Object.values(values||{}).map(show).filter(v=>v!=="blank");
 return parts.length?parts.join(", "):"blank";
}

/** The message the database gives a person who tries to change a locked field (hint `locked_field`). */
export const isLockedError=(e:{message?:string;hint?:string}|null|undefined):boolean=>!!e&&(e.hint==="locked_field"||/^This is locked \(/.test(e.message||""));
