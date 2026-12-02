// Ported from LifePath lib/supabase/automatic-writer.ts @ f664ba8
// Every automatic writer goes through the confidence gate (docs/LIFEPATH_CORE_PORT.md, Phase 1). Wrapping a Supabase
// client with asAutomaticWriter() marks each write it sends (insert, update, upsert, delete and database function
// calls) with the request header `x-buildpath-writer: <source>`. The database's gate (private.confidence_gate,
// migration *_core_confidence_scale.sql) reads it and applies the scale's rules to every scored field that write
// would change: lower never overwrites higher, 9 and 10 are never changed automatically, an equal score only
// replaces a value with a more specific one, and agreement raises a guess to 4.
//
// The header only names the source; the score comes from the database's own table (never above 8 for an automatic
// writer). Reads are untouched. Against a database without the gate the header is ignored and writes behave exactly
// as before.
// No imports, so every test loader and runtime can load it. KNOWN_SOURCES is SOURCE_SCORES' keys
// (lib/core/confidence-scale.ts); tests/confidence-scale.test.mjs checks the two lists match.
export const KNOWN_SOURCES=["lock","team","team_confirm","client","subcontractor","signed_contract","permit","inspection_report",
 "signed_change_order","signed_document","supplier_invoice","receipt","sub_invoice","quickbooks","spreadsheet","buildertrend","jobtread",
 "document","carrier_record","photo_metadata","document_metadata","instrument","agreement","email","text_message","call_note","voice_note",
 "field_note","place_lookup","auto_merge","inferred","approximate","ai_draft","nightly_ai","ai_guess"] as const;
export type ScoreSource=typeof KNOWN_SOURCES[number];

export const WRITER_HEADER="x-buildpath-writer";
const WRITES=new Set(["insert","update","upsert","delete"]);
const MARK=Symbol.for("buildpath.automaticWriter"),RAW=Symbol.for("buildpath.automaticWriter.raw");

/** The header value: the source, and an optional lower cap (a derived fact inherits its weakest input, rule 6). */
export function writerHeader(source:ScoreSource|"undo",cap?:number|null){
 if(source==="undo")return "undo";
 if(!(KNOWN_SOURCES as readonly string[]).includes(source))throw Error("Unknown confidence source: "+source);
 const c=typeof cap==="number"&&Number.isFinite(cap)?Math.max(1,Math.min(10,Math.round(cap))):null;
 return c===null?source:`${source};${c}`;
}

type WithHeader={setHeader?:(name:string,value:string)=>unknown};
function tag<T>(builder:T,value:string):T{
 const b=builder as unknown as WithHeader;
 if(b&&typeof b.setHeader==="function")b.setHeader(WRITER_HEADER,value);
 return builder;
};
function wrapQuery<T extends object>(query:T,value:string):T{
 return new Proxy(query,{get(target,prop,receiver){
  const v=Reflect.get(target,prop,receiver);
  if(typeof prop==="string"&&WRITES.has(prop)&&typeof v==="function")return (...args:unknown[])=>tag((v as (...a:unknown[])=>unknown).apply(target,args),value);
  return typeof v==="function"?v.bind(target):v;
 }});
}

/** The same client, with every write it makes declared as coming from `source`. Wrapping an already wrapped client
 * replaces its source: the innermost code knows best what it writes (a helper declaring itself inside a nightly pass). */
export function asAutomaticWriter<T extends object>(client:T,source:ScoreSource|"undo",cap?:number|null):T{
 const value=writerHeader(source,cap);
 const raw=((client as Record<symbol,unknown>)[RAW] as T|undefined)??client;
 return new Proxy(raw,{get(target,prop,receiver){
  if(prop===MARK)return value;
  if(prop===RAW)return target;
  const v=Reflect.get(target,prop,receiver);
  if(prop==="from"&&typeof v==="function")return (...args:unknown[])=>{const q=(v as (...a:unknown[])=>unknown).apply(target,args);return q&&typeof q==="object"?wrapQuery(q as object,value):q;};
  if(prop==="rpc"&&typeof v==="function")return (...args:unknown[])=>tag((v as (...a:unknown[])=>unknown).apply(target,args),value);
  if(prop==="schema"&&typeof v==="function")return (...args:unknown[])=>{const c=(v as (...a:unknown[])=>unknown).apply(target,args);return c&&typeof c==="object"?asAutomaticWriter(c as object,source,cap):c;};
  return typeof v==="function"?v.bind(target):v;
 }});
}
/** The source a wrapped client declares, or null. */
export function declaredSource(client:unknown):string|null{
 return client&&typeof client==="object"?((client as Record<symbol,unknown>)[MARK] as string|undefined)??null:null;
}

// Registered for library code that declares its own source without importing this module (several test loaders load
// those files with fixed import lists).
(globalThis as Record<symbol,unknown>)[Symbol.for("buildpath.asAutomaticWriter")]=asAutomaticWriter;
