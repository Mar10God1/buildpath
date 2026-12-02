// Adapted from LifePath lib/photo-metadata.ts @ f664ba8
// Reads a photo's own capture time and GPS from the untouched file, before anything re-encodes it.
// exifr loads only when a file is actually read. Times are kept as the camera wrote them: the local clock time, plus
// the offset when the camera recorded one. Nothing is guessed here.
const exifr=async()=>{const m=await import("exifr");return (m as unknown as {default?:typeof m}).default??m;};

export type PhotoFacts={
 /** "2026-06-14T09:05:00", the camera's own clock. */
 local_time:string|null;
 /** "-05:00" when the camera recorded it. */
 offset:string|null;
 location:{latitude:number;longitude:number}|null;
};
export const NO_FACTS:PhotoFacts={local_time:null,offset:null,location:null};

const pad=(n:number)=>String(n).padStart(2,"0");
/** "2026:06:14 09:05:00" as a local time, or null when it is not a real date. */
export function exifTime(value:unknown):string|null{
 const m=/^(\d{4})[:-](\d{2})[:-](\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/.exec(typeof value==="string"?value.trim():"");
 if(!m)return null;
 const [y,mo,d,h,mi,s]=[m[1],m[2],m[3],m[4],m[5],m[6]||"0"].map(Number);
 const t=new Date(Date.UTC(y,mo-1,d,h,mi,s));
 if(y<1990||t.getUTCFullYear()!==y||t.getUTCMonth()!==mo-1||t.getUTCDate()!==d||h>23||mi>59||s>59)return null;
 return `${y}-${pad(mo)}-${pad(d)}T${pad(h)}:${pad(mi)}:${pad(s)}`;
}
export function validLocation(v:unknown):{latitude:number;longitude:number}|null{
 const o=v&&typeof v==="object"?v as Record<string,unknown>:{},a=o.latitude,b=o.longitude;
 if(typeof a!=="number"||typeof b!=="number"||!Number.isFinite(a)||!Number.isFinite(b)||Math.abs(a)>90||Math.abs(b)>180)return null;
 return a===0&&b===0?null:{latitude:a,longitude:b}; // 0,0 is what cameras write when they have no fix
}
export async function readPhotoFacts(input:Blob|Uint8Array):Promise<PhotoFacts>{
 const out:PhotoFacts={...NO_FACTS};
 try{
  const x=await exifr();
  const d=await x.parse(input as Blob,{pick:["DateTimeOriginal","CreateDate","OffsetTimeOriginal","OffsetTime"],reviveValues:false});
  out.local_time=exifTime(d?.DateTimeOriginal)??exifTime(d?.CreateDate);
  const off=d?.OffsetTimeOriginal??d?.OffsetTime;
  if(out.local_time&&typeof off==="string"&&/^[+-](0\d|1[0-4]):[0-5]\d$/.test(off.trim()))out.offset=off.trim();
 }catch{/* many files carry no readable details */}
 try{out.location=validLocation(await (await exifr()).gps(input as Blob));}catch{/* GPS is optional */}
 return out;
}
/** The instant a photo was taken. `clockOffset` (minutes from UTC, e.g. -300) is the uploader's own, used only when
 *  the camera recorded none. A time in the future is a wrong camera clock and is ignored. */
export function takenAt(f:PhotoFacts,clockOffset:number|null,now=Date.now()):string|null{
 if(!f.local_time)return null;
 const min=f.offset?(f.offset[0]==="-"?-1:1)*(Number(f.offset.slice(1,3))*60+Number(f.offset.slice(4))):clockOffset;
 if(min===null||!Number.isFinite(min))return null;
 const ms=Date.parse(f.local_time+"Z")-min*60000;
 return Number.isFinite(ms)&&ms<=now+5*60000?new Date(ms).toISOString():null;
}
