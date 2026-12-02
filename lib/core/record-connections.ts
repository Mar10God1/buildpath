// Adapted from LifePath lib/record-connections.ts @ f664ba8
// Links between records. `relationships` and `evidence_links` keep the type and id columns they always had, and
// also carry the records id of each end (kept in step by private.link_records), so the core can follow a link
// without knowing which table a record lives in. `generated` marks a link an automatic writer made.
// LifePath's starburst drawing and its family grouping are not ported.
import type {RecordKind} from "./records";

export const isUuid=(v:unknown):v is string=>typeof v==="string"&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

export type ConnectionNode={id:string;title:string;kind:RecordKind;source_table:string;source_id:string};
export type RecordConnection={
 id:string;project_id:string;from_record_id:string|null;to_record_id:string|null;relationship_type:string;
 generated:boolean;is_user_confirmed:boolean;confidence_score:number|null;confidence_source:string|null;
};
export const CONNECTION_COLUMNS="id,project_id,from_record_id,to_record_id,relationship_type,generated,is_user_confirmed,confidence_score,confidence_source";

/** A new link asked for by records id: two different records and a short relationship name. */
export function validConnection(b:unknown):b is {from:string;to:string;relationship:string}{
 if(!b||typeof b!=="object")return false;const v=b as Record<string,unknown>;
 return isUuid(v.from)&&isUuid(v.to)&&v.from!==v.to&&typeof v.relationship==="string"&&/^[a-z][a-z_]{1,39}$/.test(v.relationship);
}
/** The row to insert for a link asked for by records id; the database fills the type and id columns. */
export const connectionInsert=(projectId:string,b:{from:string;to:string;relationship:string})=>(
 {project_id:projectId,from_record_id:b.from,to_record_id:b.to,relationship_type:b.relationship});

/** How a link is described to people: confirmed by someone, or suggested by an automatic step. */
export function connectionKind(l:Pick<RecordConnection,"generated"|"is_user_confirmed"|"confidence_score">):"Confirmed"|"Saved"|"Suggested"{
 if(l.is_user_confirmed)return "Confirmed";
 if(l.generated||(l.confidence_score!=null&&l.confidence_score<4))return "Suggested";
 return "Saved";
}
export const connectionLabel=(relationshipType:string):string=>relationshipType.replace(/_/g," ");

/** The records directly linked to `centerId`, one link each: a person's link beats a generated one. */
export function directConnections(centerId:string,links:RecordConnection[]):Map<string,RecordConnection>{
 const direct=new Map<string,RecordConnection>();
 for(const l of links){
  const other=l.from_record_id===centerId?l.to_record_id:l.to_record_id===centerId?l.from_record_id:null;
  if(!other||other===centerId)continue;
  const old=direct.get(other);
  if(!old||(old.generated&&!l.generated)||(!old.is_user_confirmed&&l.is_user_confirmed))direct.set(other,l);
 }
 return direct;
}
