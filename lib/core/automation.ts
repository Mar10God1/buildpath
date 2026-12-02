// Adapted from LifePath lib/automation.ts @ f664ba8
// "Automate boldly, fix easily." Shared types and pure helpers for automatic changes. Safe on client and server.
//
// One difference from LifePath: the database writes automation_log itself (private.track_changes, migration
// *_core_automation.sql), from each automatic write it sees, so app code never composes an Undo. On a job with
// several people an app-written Undo could be planted by one person for another to press.

/** One step that reverses part of an automatic change. Runs with the signed-in user's own permissions. */
export type UndoStep=
 /** only_if: the step applies only while these columns still hold these values (a draft nobody has sent or accepted). */
 |{op:'delete';table:string;match:Record<string,string|number|boolean|null>;only_if?:Record<string,string>}
 /** expect: what the automatic change wrote. A column a person has changed since keeps the person's value. */
 |{op:'update';table:string;match:Record<string,string|number|boolean|null>;set:Record<string,unknown>;expect?:Record<string,unknown>;only_if?:Record<string,string>}
 |{op:'insert';table:string;row:Record<string,unknown>}
 |{op:'rpc';fn:string;args?:Record<string,unknown>}
 /** Takes one value out of a list column, leaving the rest of the list as it is now. */
 |{op:'array_remove';table:string;match:Record<string,string|number|boolean|null>;column:string;value:string};

export type AutomationEntry={
 id:string;kind:string;title:string;detail:string|null;href:string|null;source:string|null;batch_id:string|null;
 record_table:string|null;record_id:string|null;created_at:string;undone_at:string|null;can_undo:boolean;
};

/** Tables an undo step may touch. Row level security on each one still decides what the person pressing Undo may do. */
export const UNDO_TABLES=new Set([
 'project_events','change_orders','daily_logs','extraction_candidates','people','companies','relationships','evidence_links','field_submissions',
]);
/** Database functions an undo step may call. Each checks access itself. */
export const UNDO_FUNCTIONS=new Set<string>(["undo_record_merge"]);
/** List columns an array_remove step may edit. */
export const UNDO_ARRAY_COLUMNS:Record<string,ReadonlySet<string>>={change_orders:new Set(['source_evidence_ids']),daily_logs:new Set(['source_submission_ids'])};

const ident=/^[a-z_][a-z0-9_]{0,62}$/;
export function validUndoSteps(value:unknown):value is UndoStep[]{
 if(!Array.isArray(value)||value.length>500)return false;
 return value.every(step=>{
  if(!step||typeof step!=='object')return false;
  const s=step as Record<string,unknown>;
  if(s.op==='rpc')return typeof s.fn==='string'&&UNDO_FUNCTIONS.has(s.fn)&&(s.args===undefined||(typeof s.args==='object'&&s.args!==null));
  if(typeof s.table!=='string'||!UNDO_TABLES.has(s.table))return false;
  if(s.op==='insert')return !!s.row&&typeof s.row==='object'&&Object.keys(s.row).every(k=>ident.test(k));
  const match=s.match as Record<string,unknown>|undefined;
  if(!match||typeof match!=='object'||!Object.keys(match).length||!Object.keys(match).every(k=>ident.test(k)))return false;
  for(const extra of [s.expect,s.only_if])if(extra!==undefined&&(!extra||typeof extra!=='object'||!Object.keys(extra).every(k=>ident.test(k))))return false;
  if(s.op==='delete')return true;
  if(s.op==='array_remove')return typeof s.column==='string'&&!!UNDO_ARRAY_COLUMNS[s.table]?.has(s.column)&&typeof s.value==='string'&&s.value.length>0&&s.value.length<=200;
  if(s.op==='update')return !!s.set&&typeof s.set==='object'&&Object.keys(s.set).length>0&&Object.keys(s.set as object).every(k=>ident.test(k)&&k!=='user_id'&&k!=='id');
  return false;
 });
}

/** A stable key for "this guess about these things", so a rejected guess isn't repeated. Order-independent. */
export function feedbackKey(...parts:(string|null|undefined)[]){
 return parts.filter((p):p is string=>!!p).map(p=>p.trim().toLowerCase()).sort().join('|').slice(0,500);
}

const text=(v:unknown)=>typeof v==='string'?v:v==null?'':String(v);
/** The key the database files a new automatic row under (private.automation_feedback_key), so a writer can check a
 *  row against what was undone before writing it again. Null for tables that are not checked. */
export function feedbackKeyFor(table:string,row:Record<string,unknown>):string|null{
 const pv=(row.proposed_value&&typeof row.proposed_value==='object'?row.proposed_value:{}) as Record<string,unknown>;
 let key:string|null=null;
 if(table==='project_events')key=text(row.title).trim().toLowerCase()+'|'+text(row.start_at).slice(0,10);
 else if(table==='extraction_candidates')key=(text(row.candidate_key)||text(row.candidate_type))+'|'+(text(pv.title)||text(pv.name)||text(pv.summary)).trim().toLowerCase();
 else if(table==='relationships')key=text(row.from_type)+':'+text(row.from_id)+'|'+text(row.relationship_type)+'|'+text(row.to_type)+':'+text(row.to_id);
 else if(table==='evidence_links')key=text(row.evidence_id)+'|'+text(row.entity_type)+':'+text(row.entity_id)+'|'+text(row.relationship);
 return key===null?null:key.slice(0,500);
}

const LABELS:Record<string,string>={
 'record.merge':'Duplicates merged',
 'extraction_candidates.insert':'Suggested from a document or capture','extraction_candidates.update':'Suggestion updated','extraction_candidates.delete':'Suggestion removed',
 'daily_logs.insert':'Daily log drafted','daily_logs.update':'Daily log draft rewritten','daily_logs.delete':'Daily log removed',
 'change_orders.insert':'Change order drafted','change_orders.update':'Change order updated','change_orders.delete':'Change order removed',
 'project_events.insert':'Added to the timeline','project_events.update':'Timeline item updated','project_events.delete':'Timeline item removed',
 'people.insert':'Contact added','people.update':'Contact updated','people.delete':'Contact removed',
 'companies.insert':'Company added','companies.update':'Company updated','companies.delete':'Company removed',
 'relationships.insert':'Records connected','relationships.update':'Connection updated','relationships.delete':'Connection removed',
 'field_submissions.insert':'Capture added','field_submissions.update':'Capture filed','field_submissions.delete':'Capture removed',
 'evidence_links.insert':'Document linked','evidence_links.update':'Document link updated','evidence_links.delete':'Document link removed',
};
export function automationLabel(kind:string){return LABELS[kind]||'Automatic change';}

const SOURCE_WORDS:Record<string,string>={
 ai_draft:'an AI draft',nightly_ai:'the nightly AI pass',ai_guess:'an AI guess',spreadsheet:'a spreadsheet import',quickbooks:'QuickBooks',
 buildertrend:'a Buildertrend import',jobtread:'a JobTread import',document:'a document',receipt:'a receipt',supplier_invoice:'a supplier invoice',
 sub_invoice:'a sub invoice',signed_contract:'a signed contract',signed_change_order:'a signed change order',signed_document:'a signed document',
 permit:'a permit',inspection_report:'an inspection report',photo_metadata:'a photo\'s details',document_metadata:'a document\'s details',
 email:'an email',text_message:'a text message',call_note:'a call note',voice_note:'a voice note',field_note:'a field note',
 place_lookup:'a place lookup',auto_merge:'an automatic merge',inferred:'BuildPath\'s working-out',approximate:'a rough guess',
 team:'the team',team_confirm:'the team',client:'the client',subcontractor:'a subcontractor',legacy:'an earlier entry',undo:'an Undo',
};
/** "a spreadsheet import" for a source name; anything unknown reads "an automatic update". */
export function sourceWords(source:string|null|undefined):string{
 const key=String(source||'').split(/[:;]/)[0];
 if(key==='agreement')return 'two sources that agree';
 return SOURCE_WORDS[key]||'an automatic update';
}
