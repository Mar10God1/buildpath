// Adapted from LifePath lib/photo-moments.ts @ f664ba8
// Photos taken around the same time and place are one visit to the job ("moment"). Each moment becomes one
// daily-log entry. LifePath compares place names; jobsite photos carry GPS, so places are compared by distance.

/** A new moment starts after this long with no photos. */
export const MOMENT_GAP_MINUTES=90;
/** Farther apart than this is a different place. Phone GPS is often off by tens of metres, so this is generous. */
export const MOMENT_PLACE_METERS=400;

export type LatLng={latitude:number;longitude:number};
export type MomentPhoto={id:string;project_id:string;taken_at:string|null;location:LatLng|null};
export type PhotoMoment<T extends MomentPhoto=MomentPhoto>={key:string;project_id:string;photos:T[];start:string;end:string;location:LatLng|null};

/** Straight-line distance in metres. */
export function metersBetween(a:LatLng,b:LatLng){
 const rad=Math.PI/180,dLat=(b.latitude-a.latitude)*rad,dLng=(b.longitude-a.longitude)*rad;
 const h=Math.sin(dLat/2)**2+Math.cos(a.latitude*rad)*Math.cos(b.latitude*rad)*Math.sin(dLng/2)**2;
 return 2*6371000*Math.asin(Math.min(1,Math.sqrt(h)));
}
export const placesConflict=(a:LatLng|null,b:LatLng|null,meters=MOMENT_PLACE_METERS)=>!!a&&!!b&&metersBetween(a,b)>meters;

/** Splits photos into moments: in capture order, a new moment starts after a 90-minute gap or when the place changes. */
export function photoMoments<T extends MomentPhoto>(photos:readonly T[],{gapMinutes=MOMENT_GAP_MINUTES,meters=MOMENT_PLACE_METERS}:{gapMinutes?:number;meters?:number}={}):PhotoMoment<T>[]{
 const byJob=new Map<string,{p:T;ms:number}[]>();
 for(const p of photos){
  const ms=p.taken_at?Date.parse(p.taken_at):NaN;if(!Number.isFinite(ms))continue;
  byJob.set(p.project_id,[...(byJob.get(p.project_id)||[]),{p,ms}]);
 }
 const out:PhotoMoment<T>[]=[];
 for(const [project_id,items] of byJob){
  const runs:{p:T;ms:number}[][]=[];
  for(const item of items.sort((a,b)=>a.ms-b.ms||a.p.id.localeCompare(b.p.id))){
   const run=runs.at(-1),last=run?.at(-1);
   // Compare with every located photo so far, so a chain of close photos can't drift from one place to another.
   if(run&&last&&item.ms-last.ms<=gapMinutes*60000&&!run.some(r=>placesConflict(r.p.location,item.p.location,meters)))run.push(item);
   else runs.push([item]);
  }
  for(const run of runs){
   const list=run.map(r=>r.p);
   out.push({key:momentKey(list.map(p=>p.id)),project_id,photos:list,start:new Date(run[0].ms).toISOString(),end:new Date(run.at(-1)!.ms).toISOString(),
    location:list.find(p=>p.location)?.location??null});
  }
 }
 return out.sort((a,b)=>a.start.localeCompare(b.start)||a.key.localeCompare(b.key));
}
/** Stable for the same set of photos, whatever order they arrive in. */
export function momentKey(ids:readonly string[]){
 const sorted=[...new Set(ids)].sort();let h=0;for(const ch of sorted.join('|'))h=(h*31+ch.charCodeAt(0))|0;
 return 'moment:'+sorted[0]+':'+sorted.length+':'+(h>>>0).toString(36);
}
