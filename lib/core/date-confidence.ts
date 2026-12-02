// Ported from LifePath lib/date-confidence.ts @ f664ba8 (unchanged)
import {evidenceWinner} from "./evidence-policy";
/** Provenance for uncertain dates; distinct from whether an event itself happened. */
export type DateSource="memory"|"photo_metadata"|"video_metadata"|"document"|"official_record"|"other";
export type DateEvidence={
 score:number;source:DateSource;note:string;value:string|null;
 reviewed_at:string;history?:Array<{score:number;source:DateSource;note:string;value:string|null;reviewed_at:string}>;
};
export const dateSources:Record<DateSource,string>={
 memory:"My memory",photo_metadata:"Photo metadata",video_metadata:"Video metadata",
 document:"Document or ticket",official_record:"Official record",other:"Other evidence"
};
export function dateValue(row:{start_date?:string|null;start_year?:number|null;end_date?:string|null;end_year?:number|null},side:"start"|"end"){
 return side==="start"?(row.start_date||(row.start_year?String(row.start_year):null)):(row.end_date||(row.end_year?String(row.end_year):null));
}
export function isDateSource(value:unknown):value is DateSource{
 return typeof value==="string" && Object.keys(dateSources).includes(value);
}
export function validDateEvidence(value:unknown):value is {score:number;source:DateSource;note:string}{
 if(!value||typeof value!=="object")return false;
 const v=value as Record<string,unknown>;
 return typeof v.score==="number"&&Number.isInteger(v.score)&&v.score>=0&&v.score<=100
  &&isDateSource(v.source)&&typeof v.note==="string"&&v.note.length<=500;
}
export function evidenceFor(details:unknown,side:"start"|"end"):DateEvidence|null{
 const d=details&&typeof details==="object"?details as Record<string,unknown>:{};
 const values=d.date_evidence&&typeof d.date_evidence==="object"?d.date_evidence as Record<string,unknown>:{};
 const e=values[side];
 if(!e||typeof e!=="object")return null;
 const a=e as Record<string,unknown>;
 return validDateEvidence(a)?e as DateEvidence:null;
}
export function withDateEvidence(details:Record<string,unknown>,side:"start"|"end",input:{score:number;source:DateSource;note:string},value:string|null,now:string){
 const original=details.date_evidence&&typeof details.date_evidence==="object"?details.date_evidence as Record<string,unknown>:{};
 const current=evidenceFor(details,side);
 const history=Array.isArray(current?.history)?current.history.slice(-29):[];
 const changed=Boolean(current&&(current.value!==value||current.score!==input.score||current.source!==input.source||current.note!==input.note));
 const next:DateEvidence={...input,value,reviewed_at:now,history:changed?[...history,{score:current!.score,source:current!.source,note:current!.note,value:current!.value,reviewed_at:current!.reviewed_at}]:history};
 return {...details,date_evidence:{...original,[side]:next}};
}
/** Higher-supported linked evidence wins; exact ties keep the existing value. */
export function decideDateCorrection(current:DateEvidence|null,next:{score:number;source:DateSource;value:string|null},linked:boolean){
 if(!next.value||!["photo_metadata","video_metadata","document","official_record"].includes(next.source))return "review" as const;
 return evidenceWinner(current?{source:current.source,quality:current.score}:null,{source:next.source,quality:next.score},linked)==="replace"?"replace" as const:"review" as const;
}
