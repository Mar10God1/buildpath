// Ported from LifePath lib/photo-duplicates.ts @ f664ba8
/** Exact content fingerprints ignore filenames, dates and captions. */
export async function photoFingerprint(file:Blob){const digest=await crypto.subtle.digest('SHA-256',await file.arrayBuffer());return Array.from(new Uint8Array(digest),byte=>byte.toString(16).padStart(2,'0')).join('');}
export function markDuplicatePhotos<T extends {hash?:string;selected:boolean;duplicate?:string}>(photos:readonly T[],existing:ReadonlySet<string>){const seen=new Set<string>();return photos.map(photo=>{if(!photo.hash)return photo;const duplicate=existing.has(photo.hash)?'Already in your library':seen.has(photo.hash)?'Duplicate in this batch':undefined;seen.add(photo.hash);return {...photo,duplicate,selected:duplicate?false:photo.selected};});}

/** A bad file should be reported individually; auth/storage/database faults pause the batch. */
export function isPhotoImportValidationError(status:number,reason:string){
 return status===400&&/^(Invalid original photo metadata|Invalid photo details|Enter a valid photo date|Enter a valid date and time|Check the photo location)/.test(reason);
}
