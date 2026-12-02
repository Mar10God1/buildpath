// Adapted from LifePath lib/photo-display-copies-server.ts @ f664ba8
// Small WebP copies of job photos. LifePath saves them with a server key; BuildPath makes each one when it is asked
// for, with the viewer's own access, so there is no stored preview to fake and the original is only ever read.
import sharp from "sharp";
export const DISPLAY_COPY_SIZES={thumb:240,card:480,display:960,large:1600} as const;
export type DisplayCopySize=keyof typeof DISPLAY_COPY_SIZES;
export const isCopySize=(v:unknown):v is DisplayCopySize=>typeof v==="string"&&Object.prototype.hasOwnProperty.call(DISPLAY_COPY_SIZES,v);
const QUALITY:Record<DisplayCopySize,number>={thumb:70,card:72,display:80,large:75};
export const MAX_SOURCE_BYTES=32*1024*1024;
const MAX_PIXELS=64_000_000;
export class Unsupported extends Error{}
export async function renderDisplayCopy(input:Uint8Array,size:DisplayCopySize):Promise<Buffer>{
 if(input.byteLength>MAX_SOURCE_BYTES)throw new Unsupported("Original is larger than 32 MB.");
 try{
  const meta=await sharp(input,{limitInputPixels:MAX_PIXELS}).metadata();
  // Only real photos: SVG and other document formats are never rendered.
  if(!["jpeg","png","webp"].includes(meta.format||"")||(meta.pages||1)>1)throw new Unsupported("Not a photo.");
  const px=DISPLAY_COPY_SIZES[size];
  // autoOrient applies the camera's rotation; the copy carries no location or other details.
  return await sharp(input,{limitInputPixels:MAX_PIXELS}).rotate().resize({width:px,height:px,fit:"inside",withoutEnlargement:true}).webp({quality:QUALITY[size],effort:4}).toBuffer();
 }catch(e){throw e instanceof Unsupported?e:new Unsupported("This image can't be read.");}
}
