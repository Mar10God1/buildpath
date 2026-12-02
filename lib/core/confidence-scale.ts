// Ported from LifePath lib/confidence-scale.ts @ f664ba8
// Changed for BuildPath: the source names (SOURCE_SCORES, LEGACY_*), who a person is (team / client /
// subcontractor instead of owner / Path Mate / Storyteller), and the older fields legacyScore() reads. The numbers
// and the rules (decide, scoreAfter, derivedScore, moreSpecific, Undo) are LifePath's, unchanged, with one addition:
// rule 3b, a source may replace its own earlier value at the same score (an AI redrafting its untouched draft, an
// import syncing a figure it brought in). Without it, regenerating a daily log draft would change nothing.
/**
 * The 10-point confidence scale (docs/LIFEPATH_CORE_PORT.md, Phase 1). One integer per stored fact, 1 to 10, higher
 * is surer. This file is the single source of truth for the scale's rules in TypeScript; the database applies the
 * same rules in private.confidence_decide (supabase/migrations/*_core_confidence_scale.sql), and
 * tests/confidence-scale.integration.mjs checks the two agree case by case.
 *
 * Older confidence fields (the 0-1 `confidence` columns, relationships.is_user_confirmed, the demo verticals'
 * confirmed / candidate status) stay filled. They are read through legacyScore() when a fact has no stored score
 * yet, and 0-100 numbers are derived from a score with percentFromScore().
 */

export type ConfidenceScore=1|2|3|4|5|6|7|8|9|10;
export const SCORE_MIN=1, SCORE_MAX=10;
/** A fact with no score is treated as 3 until backfilled (section 2). */
export const UNSCORED=3;
/** Agreement between independent sources raises a 1–3 fact to this, never higher (rule 4). */
export const AGREEMENT_SCORE=4;
/** Derived facts never score higher than this (rule 6). */
export const DERIVED_CAP=4;
/** Only a person may change facts at or above this (rule 2). */
export const HUMAN_ONLY=9;

/** What each score means, for documentation and for any screen that already shows a confidence label. */
export const SCORE_MEANING:Record<ConfidenceScore,string>={
 10:'Locked as true by a person',9:'Entered or confirmed by the team',8:'Confirmed by the client or the sub',7:'Official record',
 6:'Trusted import',5:'Read from the file itself',4:'Sources agree',3:'Worked out from one source',2:'Approximate',1:'Guess',
};

/**
 * Where a writer's information comes from, and the score that source earns. Every automatic writer names one of
 * these when it declares itself (lib/core/automatic-writer.ts). Sources that do not fit a row of the scale are
 * scored one lower than the row they most resemble (LifePath docs/confidence-scale/DECISIONS.md, D5-D9).
 */
export const SOURCE_SCORES={
 // People
 lock:10, team:9, team_confirm:9, client:8, subcontractor:8,
 // Official records
 signed_contract:7, permit:7, inspection_report:7, signed_change_order:7, signed_document:7,
 // Trusted imports with exact details
 supplier_invoice:6, receipt:6, sub_invoice:6, quickbooks:6, spreadsheet:6, buildertrend:6, jobtread:6, document:6,
 carrier_record:6, // an insurer's own record: like an official record, but not signed by both sides
 // Read from the file or the device itself
 photo_metadata:5, document_metadata:5, instrument:5,
 // Worked out
 agreement:4,
 email:3, text_message:3, call_note:3, voice_note:3, field_note:3, place_lookup:3, auto_merge:3, inferred:3,
 // Approximate and guesses
 approximate:2, ai_draft:1, nightly_ai:1, ai_guess:1,
} as const satisfies Record<string,number>;
export type ScoreSource=keyof typeof SOURCE_SCORES;
export const isScoreSource=(v:unknown):v is ScoreSource=>typeof v==='string'&&Object.prototype.hasOwnProperty.call(SOURCE_SCORES,v);

export function clampScore(n:unknown):ConfidenceScore|null{
 const v=typeof n==='string'&&n.trim()!==''?Number(n):n;
 if(typeof v!=='number'||!Number.isFinite(v))return null;
 return Math.max(SCORE_MIN,Math.min(SCORE_MAX,Math.round(v))) as ConfidenceScore;
}
export const isScore=(n:unknown):n is ConfidenceScore=>typeof n==='number'&&Number.isInteger(n)&&n>=SCORE_MIN&&n<=SCORE_MAX;

/** One stored score. `prev` keeps the score it replaced so Undo can put it back (rule 8). */
export type StoredScore={s:ConfidenceScore;src:string;at?:string;prev?:{s:ConfidenceScore;src:string}|null};
export type ScoreMap=Record<string,StoredScore>;

// ---------------------------------------------------------------------------------------------------------------
// Legacy values → score (the mapping table at the end of docs/confidence-scale/CURRENT.md)

/** Confidence words on older rows: the demo verticals' status (confirmed / candidate) and date kinds. */
export const LEGACY_WORD_SCORES:Record<string,ConfidenceScore>={
 documented:7, confirmed:9, verified:9, exact:9, user:9,
 approximate:2, estimated:2, uncertain:2, low:1, inferred:3, guess:1, candidate:1, unknown:3,
};
/** Provenance words on older rows: evidence.source_system, field_submissions.submission_type, EvidenceSource. */
export const LEGACY_SOURCE_SCORES:Record<string,ConfidenceScore>={
 user:9, manual:9, user_correction:9, team:9, client:8, subcontractor:8, vendor:8,
 signed_document:7, contract:7, permit:7, inspection:7, inspection_report:7, change_order:7,
 document:6, invoice:6, receipt:6, carrier_record:6, quickbooks:6, spreadsheet:6, import:6, buildertrend:6, jobtread:6,
 photo:5, photo_metadata:5, exif:5, instrument:5,
 email:3, text_message:3, call_note:3, voice_note:3, text:3, call:3, sync:3, inferred:3, derived:3, auto:3,
 ai:1, ai_draft:1, nightly:1,
};
/** A 0–100 percentage (date_evidence.score, field_evidence.score, the old EVIDENCE_WEIGHTS). A 0–1 `confidence`
 * column maps through this after ×100 (scoreFromFraction). */
export function scoreFromPercent(p:number):ConfidenceScore{
 if(!Number.isFinite(p))return UNSCORED;
 if(p>=100)return 9; // user_correction / a person's 100%: entered or confirmed by the team
 if(p>=97)return 7;  // official records, transcripts, certificates (97–99)
 if(p>=91)return 6;  // documents, tickets, calendars, résumés (91–96)
 if(p>=85)return 5;  // photo and video metadata (85–90)
 if(p>=70)return 4;  // memory / "remembered" defaults sit at 70–80 when not a person's own entry
 if(p>=50)return 3;  // unknown provenance (55), "estimated" 60
 if(p>=30)return 2;  // uncertain / inferred (25–35)
 return 1;
}
/** A 0–1 fraction (project_events.confidence, relationships.confidence, extraction_candidates.confidence). */
export const scoreFromFraction=(f:number):ConfidenceScore=>scoreFromPercent(Number.isFinite(f)?Math.round(f*100):NaN);
/** The 0–100 number older screens still show, derived from a score. */
export function percentFromScore(s:ConfidenceScore):number{
 return ({10:100,9:100,8:97,7:98,6:95,5:90,4:75,3:55,2:35,1:20} as Record<number,number>)[s]??55;
}

export type LegacyFacts={
 confidence?:string|number|null;status?:string|null;source?:string|null;source_type?:string|null;
 is_user_confirmed?:boolean|null;ai_generated?:boolean|null;
 approximate?:boolean|null;precision?:string|null;percent?:number|null;manual_override?:boolean|null;locked?:boolean;
 userCorrected?:boolean;
};
/** BuildPath's date_precision values that mean "not known to the day". */
const ROUGH_PRECISIONS=['week','month','range','unknown','year','season'];
/** The score an older record implies, used whenever the new score is missing.
 * Mirrors private.confidence_legacy_score in the migration. */
export function legacyScore(f:LegacyFacts):ConfidenceScore{
 if(f.locked)return 10;
 if(f.manual_override||f.userCorrected||f.is_user_confirmed)return 9;
 const src=(f.source||'').toLowerCase();
 const rough=!!f.approximate||ROUGH_PRECISIONS.includes(String(f.precision||''));
 const cap=(n:ConfidenceScore)=>(rough?Math.min(n,2):n) as ConfidenceScore;
 if(f.ai_generated)return 1;
 if(typeof f.percent==='number')return cap(scoreFromPercent(f.percent));
 if(typeof f.confidence==='number')return cap(scoreFromFraction(f.confidence));
 const word=String(f.confidence||f.status||'').toLowerCase();
 if(word&&LEGACY_WORD_SCORES[word])return cap(LEGACY_WORD_SCORES[word]);
 const st=(f.source_type||src.split(':')[0]||'').toLowerCase();
 if(st&&LEGACY_SOURCE_SCORES[st])return cap(LEGACY_SOURCE_SCORES[st]);
 return cap(UNSCORED);
}
/** A date known only roughly (a week, a month, a range, unknown) scores 2 unless a person locked or corrected it. */
export function roughDate(row:{date_precision?:unknown;start_precision?:unknown;end_precision?:unknown}|null|undefined,side:'start'|'end'='start'){
 if(!row)return false;
 const r=row as Record<string,unknown>;
 return ROUGH_PRECISIONS.includes(String(r[side+'_precision']??r.date_precision??''));
}

/** A numeric column can arrive as text ("0.920"); read it as the number it is. */
const numeric=(v:unknown):string|number|null=>v==null?null:typeof v==='number'?v:typeof v==='string'&&v.trim()!==''&&Number.isFinite(Number(v))?Number(v):v as string;
/** The score of one field: the stored score when there is one, otherwise the legacy mapping. Never throws. */
export function scoreFor(row:Record<string,unknown>|null|undefined,field:string,legacy:LegacyFacts={}):ConfidenceScore{
 if(legacy.locked)return 10;
 const map=row&&typeof row==='object'?(row as {confidence_scores?:unknown}).confidence_scores:null;
 const stored=map&&typeof map==='object'?(map as Record<string,unknown>)[field]:null;
 const s=stored&&typeof stored==='object'?(stored as {s?:unknown}).s:null;
 if(isScore(s))return s;
 const dateSide=field==='start'||field==='end'?field:null;
 const rough=dateSide&&!legacy.userCorrected&&!legacy.manual_override?roughDate(row as never,dateSide):false;
 const def=map&&typeof map==='object'?(map as Record<string,{s?:unknown}>)['*']?.s:null;
 if(isScore(def)&&!legacy.userCorrected&&!legacy.manual_override)return (rough?Math.min(def,2):def) as ConfidenceScore;
 return legacyScore({approximate:rough||undefined,confidence:numeric(row?.confidence),
  source:row?.source as string|null,source_type:row?.source_type as string|null,ai_generated:row?.ai_generated as boolean|null,...legacy});
}
/** A link's score (relationships, evidence_links): one per row. */
export function linkScore(row:Record<string,unknown>|null|undefined):ConfidenceScore{
 const s=row?.confidence_score;
 if(isScore(s))return s;
 return legacyScore({confidence:typeof row?.confidence==='number'?row.confidence:row?.confidence==null?null:Number(row.confidence),
  source:row?.confidence_source as string|null,is_user_confirmed:row?.is_user_confirmed as boolean|null});
}

// ---------------------------------------------------------------------------------------------------------------
// The gate (section 2, rules 1–7)

export type GateDecision='write'|'raise'|'keep'|'disagree';
export type Incoming={value:unknown;score:number;source:string};
export type Stored={value:unknown;score:number|null|undefined;source?:string|null};

/** Nothing stored. A date group's precision on its own (start_precision defaults to 'day') is not a value. */
const blank=(v:unknown):boolean=>v===null||v===undefined||(typeof v==='string'&&v.trim()==='')||(Array.isArray(v)&&!v.length)
 ||(typeof v==='object'&&v!==null&&!Array.isArray(v)&&Object.entries(v).every(([k,x])=>/_precision$/.test(k)||blank(x)));
const norm=(v:unknown):string=>{
 if(v===null||v===undefined)return '';
 if(typeof v==='string')return v.trim().toLowerCase().replace(/\s+/g,' ');
 if(typeof v==='object'){
  if(Array.isArray(v))return JSON.stringify(v.map(norm));
  return JSON.stringify(Object.keys(v as object).sort().filter(k=>!blank((v as Record<string,unknown>)[k])).map(k=>[k,norm((v as Record<string,unknown>)[k])]));
 }
 return String(v);
};
export const sameValue=(a:unknown,b:unknown)=>norm(a)===norm(b);

const PRECISION_RANK:Record<string,number>={season:1,year:1,unknown:1,range:1,month:2,week:2,day:3,exact:3};
/** How specific a value is: blank 0; a year 1, month-and-year 2, exact date 3; for text, its number of parts. */
export function specificity(v:unknown):number{
 if(blank(v))return 0;
 if(typeof v==='number')return 1;
 if(typeof v==='string'){
  const t=v.trim();
  if(/^\d{4}$/.test(t))return 1;
  if(/^\d{4}-\d{2}$/.test(t))return 2;
  if(/^\d{4}-\d{2}-\d{2}/.test(t))return 3;
  return t.split(/\s*,\s*/).filter(Boolean).length;
 }
 if(typeof v==='object'&&!Array.isArray(v)){
  const o=v as Record<string,unknown>;
  // A date group: {start_date, start_year, start_precision} and friends.
  const precKey=Object.keys(o).find(k=>/_precision$/.test(k)&&typeof o[k]==='string');
  const dateKey=Object.keys(o).find(k=>/(_date|_at|^taken_on)$/.test(k)&&!blank(o[k]));
  const yearKey=Object.keys(o).find(k=>/_year$/.test(k)&&!blank(o[k]));
  if(dateKey||yearKey){
   const prec=precKey?PRECISION_RANK[String(o[precKey])]:undefined;
   if(dateKey)return prec??3;
   return 1;
  }
  return Object.values(o).filter(x=>!blank(x)).reduce((n:number,x)=>n+specificity(x),0);
 }
 return 1;
}
/**
 * True when `next` says everything `current` says, and more: an exact date inside the stored month or year, or
 * a street address whose city is the stored city. A different value that is merely longer is not more specific.
 */
export function moreSpecific(next:unknown,current:unknown):boolean{
 if(blank(current))return !blank(next);
 const a=specificity(next),b=specificity(current);
 if(a<=b)return false;
 const n=norm(next),c=norm(current);
 if(typeof current==='string'&&typeof next==='string'){
  // "2014-06" ⊂ "2014-06-12"; "round rock, tx" ⊂ "12 main st, round rock, tx"
  if(/^\d{4}(-\d{2})?$/.test(current.trim()))return next.trim().startsWith(current.trim());
  const parts=c.split(/\s*,\s*/).filter(Boolean);
  return parts.every(p=>n.includes(p));
 }
 if(typeof current==='object'&&current&&typeof next==='object'&&next){
  const cur=current as Record<string,unknown>,nx=next as Record<string,unknown>;
  const dk=Object.keys(cur).find(k=>/(_date|_at|^taken_on)$/.test(k)&&!blank(cur[k]));
  const yk=Object.keys(cur).find(k=>/_year$/.test(k)&&!blank(cur[k]));
  const ndk=Object.keys(nx).find(k=>/(_date|_at|^taken_on)$/.test(k)&&!blank(nx[k]));
  if(dk&&ndk){
   const cd=String(cur[dk]),nd=String(nx[ndk]);
   const prec=Object.keys(cur).find(k=>/_precision$/.test(k));
   const p=prec?String(cur[prec]):'day';
   const prefix=p==='year'?cd.slice(0,4):p==='month'?cd.slice(0,7):cd.slice(0,10);
   return nd.startsWith(prefix);
  }
  if(yk&&ndk)return String(nx[ndk]).startsWith(String(cur[yk]));
  if(yk){const nyk=Object.keys(nx).find(k=>/_year$/.test(k));return !!nyk&&String(nx[nyk])===String(cur[yk])&&a>b;}
  return Object.keys(cur).every(k=>blank(cur[k])||sameValue(cur[k],nx[k])||moreSpecific(nx[k],cur[k]));
 }
 return false;
}

/** Sources count as independent when they are different kinds of evidence (a ticket and a photo, not two photos). */
export function independent(a:string|null|undefined,b:string|null|undefined){
 const kind=(s:string|null|undefined)=>String(s||'').toLowerCase().split(/[:;]/)[0].trim();
 const ka=kind(a),kb=kind(b);
 return !!ka&&!!kb&&ka!==kb&&ka!=='agreement'&&kb!=='agreement';
}

/** The very same source (name and detail, e.g. "quickbooks:inv-12"), as when an AI redrafts its own untouched draft
 * or an import syncs a figure it brought in earlier. */
export function sameSource(a:string|null|undefined,b:string|null|undefined){
 const full=(x:string|null|undefined)=>String(x||'').toLowerCase().split(';')[0].trim();
 return !!full(a)&&full(a)===full(b);
}

/**
 * The one decision every automatic writer goes through.
 * - 'write'    store the incoming value and its score
 * - 'raise'    keep the value (they agree) and raise the stored score to 4 (rule 4)
 * - 'keep'     change nothing (they agree, or the incoming value adds nothing)
 * - 'disagree' change nothing, and record the refused value with its source and score (rule 7)
 */
export function decide(stored:Stored,incoming:Incoming):GateDecision{
 const inc=clampScore(incoming.score)??1;
 if(blank(incoming.value))return 'keep';                 // an automatic writer never blanks a fact
 if(blank(stored.value))return 'write';                   // nothing there yet
 const cur=clampScore(stored.score)??UNSCORED;
 if(sameValue(stored.value,incoming.value)){
  if(cur<AGREEMENT_SCORE&&inc<HUMAN_ONLY&&independent(stored.source,incoming.source))return 'raise'; // rule 4
  return 'keep';
 }
 if(cur>=HUMAN_ONLY)return 'disagree';                    // rule 2
 if(inc>cur)return 'write';                               // rule 1
 if(inc===cur&&moreSpecific(incoming.value,stored.value))return 'write'; // rule 3
 if(inc===cur&&sameSource(stored.source,incoming.source))return 'write';     // rule 3b: a source may correct itself
 if(inc<=cur&&moreSpecific(incoming.value,stored.value))return 'disagree'; // a finer value from a weaker source: keep it, record it
 return 'disagree';
}
/** The score stored after a decision. */
export function scoreAfter(stored:Stored,incoming:Incoming,d:GateDecision):ConfidenceScore{
 const cur=clampScore(stored.score)??UNSCORED,inc=clampScore(incoming.score)??1;
 if(d==='write')return inc;
 if(d==='raise')return Math.max(cur,AGREEMENT_SCORE) as ConfidenceScore;
 return blank(stored.value)?inc:cur;
}

/** Rule 6: a derived fact inherits the lowest score among its inputs, capped at 4. */
export function derivedScore(inputs:readonly(number|null|undefined)[]):ConfidenceScore{
 const known=inputs.map(i=>clampScore(i)??UNSCORED);
 return Math.min(DERIVED_CAP,...(known.length?known:[UNSCORED])) as ConfidenceScore;
}
/** Rule 5: a person confirming or editing. The team → 9, the client or a sub → 8. Locking → 10. */
export function humanScore(who:'team'|'client'|'subcontractor',locked=false):ConfidenceScore{
 if(locked&&who==='team')return 10;
 return who==='team'?9:8;
}
/** Builds the stored entry, keeping the score it replaces so Undo can restore it (rule 8). */
export function nextStored(previous:StoredScore|null|undefined,s:ConfidenceScore,src:string,at=new Date().toISOString()):StoredScore{
 return {s,src,at,prev:previous?{s:previous.s,src:previous.src}:null};
}
/** Rule 8: what Undo puts back. */
export function undoStored(current:StoredScore|null|undefined):StoredScore|null{
 return current?.prev?{s:current.prev.s,src:current.prev.src,prev:null}:null;
}

// ---------------------------------------------------------------------------------------------------------------
// Showing it (LifePath's design option C, chosen by Martin Nov 26 2026): no numbers on screen. A detail at 3 or below is
// "worth checking"; a locked detail keeps its lock.

export const WORTH_CHECKING=3;
export const worthChecking=(score:number)=>score<=WORTH_CHECKING;
/** Percentages a person typed (the reliability slider) read through the same rule. */
export const percentWorthChecking=(percent:number)=>worthChecking(scoreFromPercent(percent));

/**
 * Which fields of a record carry a stored score of 3 or lower. Only stored scores count: a field nobody has scored
 * yet (most details typed before the scale existed) is not flagged, or nearly every record would be.
 * `lowDefault`: the record-wide default ("*") is low, so every field without its own score is low too.
 */
export function lowStoredFields(row:Record<string,unknown>|null|undefined):{low:string[];scored:string[];lowDefault:boolean}{
 const map=row&&typeof row==='object'?(row as {confidence_scores?:unknown}).confidence_scores:null;
 if(!map||typeof map!=='object'||Array.isArray(map))return {low:[],scored:[],lowDefault:false};
 const low:string[]=[],scored:string[]=[];let lowDefault=false;
 for(const [field,entry] of Object.entries(map as Record<string,unknown>)){
  const s=entry&&typeof entry==='object'?(entry as {s?:unknown}).s:null;
  if(!isScore(s))continue;
  if(field==='*'){lowDefault=worthChecking(s);continue;}
  scored.push(field);if(worthChecking(s))low.push(field);
 }
 return {low,scored,lowDefault};
}
/** Whether one field (a lock name, so "address.city" counts as "address") is worth checking. */
export function fieldWorthChecking(info:{low:string[];scored:string[];lowDefault:boolean}|null|undefined,field:string,locked=false){
 if(!info||locked)return false;
 const key=info.scored.includes(field)?field:field.split('.')[0];
 if(info.scored.includes(key))return info.low.includes(key);
 return info.lowDefault;
}
