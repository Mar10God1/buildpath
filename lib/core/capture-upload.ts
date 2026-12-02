// Filing one uploaded capture. Runs in the browser as the signed-in person: the file's own details are read before
// anything else touches it, and the database's confidence gate decides whether they may replace what is stored.
import {asAutomaticWriter} from "./automatic-writer";
import {jobForPhoto,learnedSite,type JobSite} from "./capture-filing";
import {photoFingerprint} from "./photo-duplicates";
import {NO_FACTS,readPhotoFacts,takenAt,validLocation} from "./photo-metadata";
import type {LatLng} from "./photo-moments";

type Db=any;
export type FileDetails={hash:string;taken_at:string|null;location:LatLng|null};
export async function fileDetails(file:File):Promise<FileDetails>{
 const facts=file.type.startsWith("image/")?await readPhotoFacts(file):NO_FACTS;
 // The uploader's clock on that day, so a photo from before a clock change is read correctly.
 const offset=facts.local_time?-new Date(facts.local_time).getTimezoneOffset():null;
 return {hash:await photoFingerprint(file),taken_at:takenAt(facts,offset),location:facts.location};
}
/** A capture on these jobs, visible to this person, that holds exactly this file. */
export async function existingCopy(s:Db,hash:string,projectIds:string[]):Promise<string|null>{
 const {data}=await s.from("field_submissions").select("id").eq("content_hash",hash).in("project_id",projectIds).limit(1);
 return data?.[0]?.id??null;
}
/** Where each job is, learned only from photos this person, or a company owner or admin, put there. */
export async function jobSites(s:Db,projectIds:string[]):Promise<JobSite[]>{
 if(!projectIds.length)return [];
 const {data}=await s.rpc("job_site_points",{p_projects:projectIds});
 const by=new Map<string,LatLng[]>();
 for(const r of (data||[]) as {project_id:string;latitude:unknown;longitude:unknown}[]){
  const l=validLocation({latitude:Number(r.latitude),longitude:Number(r.longitude)});
  if(l)by.set(r.project_id,[...(by.get(r.project_id)||[]),l]);
 }
 return [...by].flatMap(([project_id,points])=>{const location=learnedSite(points);return location?[{project_id,location}]:[];});
}
/** Moves the capture to the day and job its photo shows. Returns the job it ended on. */
export async function fileCapture(s:Db,capture:{id:string;project_id:string},d:FileDetails,sites:readonly JobSite[]):Promise<string>{
 const job=jobForPhoto(d.location,sites,capture.project_id);
 const w=asAutomaticWriter(s,"photo_metadata");
 if(d.taken_at)await w.from("field_submissions").update({occurred_at:d.taken_at}).eq("id",capture.id);
 if(job&&job!==capture.project_id){
  const {data}=await w.from("field_submissions").update({project_id:job}).eq("id",capture.id).select("project_id");
  if(data?.[0]?.project_id)return String(data[0].project_id);
 }
 return capture.project_id;
}
