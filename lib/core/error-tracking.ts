// Ported from LifePath lib/error-tracking.ts @ f664ba8
// Not connected to anything: Sentry is a paid service waiting for the owner.
/**
 * Error tracking (Sentry) that never carries private job data. One scrubber is shared by the browser setup,
 * the server setup and the /api/monitoring relay, so every report is cleaned before it leaves the browser and
 * cleaned again on our server before it reaches Sentry.
 *
 * What a report keeps: the error's type and (cleaned) message, the stack trace (file, function, line, code from our
 *   own source), the page's path with record IDs replaced, the release, browser/OS/runtime names, and the route.
 * What it never keeps: request bodies, form data, cookies, headers, query strings, URL fragments, user identity
 *   (id, email, IP), local variable values, breadcrumbs other than page-to-page navigation, console output, network
 *   request details, clicked element text, extra/context payloads, screenshots or session replays.
 *
 * Nothing is sent at all unless NEXT_PUBLIC_SENTRY_DSN is set.
 */

/** The parts of a Sentry event this file reads or writes. Kept loose on purpose: the SDK's own types vary by version. */
type Frame={vars?:unknown;filename?:string;abs_path?:string;[k:string]:unknown};
type ExceptionValue={type?:string;value?:string;stacktrace?:{frames?:Frame[]};[k:string]:unknown};
type Breadcrumb={category?:string;type?:string;message?:string;data?:Record<string,unknown>;[k:string]:unknown};
export type ScrubbableEvent={
 message?:string|{formatted?:string;message?:string;params?:unknown};
 logentry?:{message?:string;formatted?:string;params?:unknown};
 exception?:{values?:ExceptionValue[]};
 request?:{url?:string;method?:string;[k:string]:unknown};
 user?:unknown;extra?:unknown;contexts?:Record<string,unknown>;breadcrumbs?:Breadcrumb[];
 transaction?:string;server_name?:string;tags?:Record<string,unknown>;attachments?:unknown;
 [k:string]:unknown;
};

const UUID=/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const EMAIL=/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const PHONE=/\+?\(?\d[\d ().-]{7,}\d/g;
const LONG_NUMBER=/\b\d{5,}\b/g;
// Double-quoted values ("Rose Alvarez") and Postgres key details (Key (email)=(…)). Single quotes are left alone:
// they mostly mark code names (reading 'name') and apostrophes.
const QUOTED=/(["“])[^"”\n]{1,200}(["”])/g;
const KEY_DETAIL=/\)=\([^)\n]{1,200}\)/g;
/** Error messages are kept short; anything longer is cut, since long messages are where record text ends up. */
export const MAX_MESSAGE=240;

/** A page address without its query string or fragment, and with record IDs replaced: /people/:id. */
export function scrubUrl(url:unknown):string|undefined{
 if(typeof url!=='string'||!url)return undefined;
 return url.split(/[?#]/)[0].replace(UUID,':id').replace(LONG_NUMBER,':n');
}
/** Plain text (a browser name, a route, a tag): emails, record IDs and long numbers taken out. */
export function scrubText(text:string):string{
 return text.replace(EMAIL,'[email]').replace(UUID,':id').replace(LONG_NUMBER,':n');
}

/** An error message with anything that could be someone's details taken out: quoted text, emails, phone numbers,
 *  record IDs and long numbers, then cut to MAX_MESSAGE characters. */
export function scrubMessage(text:unknown):string|undefined{
 if(typeof text!=='string')return undefined;
 const clean=text.replace(EMAIL,'[email]').replace(UUID,':id').replace(QUOTED,'$1…$2').replace(KEY_DETAIL,')=(…)').replace(PHONE,'[number]').replace(LONG_NUMBER,'[number]');
 return clean.length>MAX_MESSAGE?clean.slice(0,MAX_MESSAGE-1)+'…':clean;
}

/** Only these context blocks survive: what kind of browser, OS and runtime hit the error, and the stack's
 *  trace ids. Everything else (state, props, SDK payloads, "extra") is dropped. */
const KEEP_CONTEXTS=new Set(['browser','os','runtime','device','trace','nextjs']);
const KEEP_TAGS=new Set(['runtime','environment','release','level','handled','mechanism','route','transaction','url','browser','browser.name','os','os.name','device','nextjs.route','nextjs.router_kind']);
const KEEP_CONTEXT_FIELDS=new Set(['name','version','family','model','type','trace_id','span_id','route_type','router_kind','router_path','route_path']);

/** Clean a Sentry event in place and return it. Safe to run twice (browser, then relay). */
export function scrubEvent<T extends ScrubbableEvent>(event:T):T{
 // Who and what: never sent.
 delete event.user;delete event.extra;delete event.server_name;delete event.attachments;
 for(const k of ['modules','debug_meta','sdkProcessingMetadata'] as const)delete (event as Record<string,unknown>)[k];
 // The request: method and cleaned path only. No body, cookies, headers, query string or environment.
 if(event.request){const url=scrubUrl(event.request.url);event.request={...(event.request.method?{method:event.request.method}:{}),...(url?{url}:{})};}
 if(event.transaction)event.transaction=scrubUrl(event.transaction)||event.transaction;
 // Messages.
 if(typeof event.message==='string')event.message=scrubMessage(event.message);
 else if(event.message&&typeof event.message==='object')event.message={formatted:scrubMessage(event.message.formatted??event.message.message)};
 if(event.logentry)event.logentry={formatted:scrubMessage(event.logentry.formatted??event.logentry.message)};
 // Exceptions: keep type, cleaned message and the stack (no local variable values).
 for(const ex of event.exception?.values||[]){
  ex.value=scrubMessage(ex.value);
  for(const frame of ex.stacktrace?.frames||[]){delete frame.vars;if(frame.abs_path)frame.abs_path=scrubUrl(frame.abs_path);if(frame.filename)frame.filename=scrubUrl(frame.filename);}
  for(const k of Object.keys(ex))if(!['type','value','stacktrace','mechanism','module','thread_id'].includes(k))delete ex[k];
 }
 // Contexts: only the allowed blocks, and only their plain descriptive fields.
 if(event.contexts){
  const kept:Record<string,unknown>={};
  for(const [name,block] of Object.entries(event.contexts)){
   if(!KEEP_CONTEXTS.has(name)||!block||typeof block!=='object')continue;
   kept[name]=Object.fromEntries(Object.entries(block as Record<string,unknown>).filter(([k,v])=>KEEP_CONTEXT_FIELDS.has(k)&&(typeof v==='string'||typeof v==='number')).map(([k,v])=>[k,typeof v==='string'?scrubText(v):v]));
  }
  event.contexts=kept;
 }
 // Tags: only known technical ones (a free-form tag could carry anything), short and cleaned.
 if(event.tags)event.tags=Object.fromEntries(Object.entries(event.tags).filter(([k,v])=>KEEP_TAGS.has(k)&&(typeof v==='string'||typeof v==='number'||typeof v==='boolean')).map(([k,v])=>[k,typeof v==='string'?scrubText(v).slice(0,80):v]));
 // Breadcrumbs: page-to-page navigation only.
 if(event.breadcrumbs)event.breadcrumbs=event.breadcrumbs.map(scrubBreadcrumb).filter((b):b is Breadcrumb=>!!b);
 return event;
}

/** Keep a breadcrumb only when it is a page navigation, with both addresses cleaned. Clicks (they carry the text of
 *  what was clicked), console lines, network requests and everything else are dropped. */
export function scrubBreadcrumb<B extends Breadcrumb>(crumb:B|null|undefined):B|null{
 if(!crumb||crumb.category!=='navigation')return null;
 const from=scrubUrl(crumb.data?.from),to=scrubUrl(crumb.data?.to);
 return {category:'navigation',type:crumb.type,timestamp:crumb.timestamp,level:crumb.level,data:{...(from?{from}:{}),...(to?{to}:{})}} as unknown as B;
}

/** Settings shared by the browser and server: no personal data, no tracing, no replay, scrubbing on every event. */
export function sentryOptions(dsn:string|undefined,environment:string|undefined){
 return {
  dsn,enabled:!!dsn,environment,
  sendDefaultPii:false,
  tracesSampleRate:0,
  maxBreadcrumbs:20,
  // Generic so they fit the SDK's own event types; the scrubber only touches the fields described above.
  beforeSend:<E extends object>(event:E):E=>scrubEvent(event as ScrubbableEvent) as E,
  beforeBreadcrumb:<B extends object>(crumb:B):B|null=>scrubBreadcrumb(crumb as Breadcrumb) as B|null,
 };
}

/** The relay only forwards to the one Sentry project BuildPath is configured for. */
export function relayTarget(dsn:string|undefined):{host:string;projectId:string}|null{
 if(!dsn)return null;
 try{
  const u=new URL(dsn);const projectId=u.pathname.replace(/^\//,'');
  if(u.protocol!=='https:'||!/^\d+$/.test(projectId)||!/(^|\.)sentry\.io$/.test(u.hostname))return null;
  return {host:u.hostname,projectId};
 }catch{return null;}
}

/**
 * Clean a whole envelope (what the browser SDK sends) before relaying it: the header must name our project, events
 * are scrubbed again, and anything that isn't an error event or a client report is dropped.
 * Returns null when the envelope is not for our project or can't be read.
 */
export function scrubEnvelope(body:string,dsn:string|undefined):string|null{
 const target=relayTarget(dsn);if(!target)return null;
 const lines=body.split('\n');
 let header:{dsn?:string;[k:string]:unknown};
 try{header=JSON.parse(lines[0]);}catch{return null;}
 const own=relayTarget(typeof header.dsn==='string'?header.dsn:undefined);
 if(!own||own.host!==target.host||own.projectId!==target.projectId)return null;
 delete header.sdk;delete (header as Record<string,unknown>).trace;
 const out=[JSON.stringify(header)];
 for(let i=1;i+1<lines.length;i+=2){
  let item:{type?:string;[k:string]:unknown};
  try{item=JSON.parse(lines[i]);}catch{return null;}
  if(item.type==='event'){
   let event:ScrubbableEvent;
   try{event=JSON.parse(lines[i+1]);}catch{return null;}
   const payload=JSON.stringify(scrubEvent(event));
   out.push(JSON.stringify({type:'event',length:new TextEncoder().encode(payload).length}),payload);
  }else if(item.type==='client_report'){
   out.push(lines[i],lines[i+1]);
  }
  // Sessions, replays, attachments, profiles, feedback and anything new are not relayed.
 }
 return out.length>1?out.join('\n'):null;
}
