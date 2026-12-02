// Which job a photo belongs to. No address lookup: a job's place is one a person saved, or one its earlier photos show.
import {metersBetween,type LatLng} from "./photo-moments";

/** Close enough to be on this job. */
export const SITE_METERS=250;
/** Two jobs this close in distance to a photo can't be told apart by GPS. */
export const TIE_METERS=150;
/** Photos a person put on a job before their place counts as the job's. */
export const LEARN_PHOTOS=3;

export type JobSite={project_id:string;location:LatLng};
/** The middle of a job's earlier photos, when enough of them agree. */
export function learnedSite(points:readonly LatLng[]):LatLng|null{
 if(points.length<LEARN_PHOTOS)return null;
 const mid=(v:number[])=>{const s=[...v].sort((a,b)=>a-b),i=s.length>>1;return s.length%2?s[i]:(s[i-1]+s[i])/2;};
 const c={latitude:mid(points.map(p=>p.latitude)),longitude:mid(points.map(p=>p.longitude))};
 return points.filter(p=>metersBetween(p,c)<=SITE_METERS).length>=Math.max(LEARN_PHOTOS,Math.ceil(points.length*2/3))?c:null;
}
/** The one job the photo was taken at, or null when none or more than one fits. */
export function jobForPhoto(photo:LatLng|null,sites:readonly JobSite[],current:string):string|null{
 if(!photo)return null;
 const near=sites.map(s=>({id:s.project_id,m:metersBetween(photo,s.location)})).sort((a,b)=>a.m-b.m);
 if(!near.length||near[0].m>SITE_METERS)return null;
 const tied=near.filter(n=>n.m-near[0].m<=TIE_METERS&&n.m<=SITE_METERS+TIE_METERS);
 if(tied.some(n=>n.id===current))return current; // the person's own choice wins a tie
 return tied.length===1?near[0].id:null;
}
