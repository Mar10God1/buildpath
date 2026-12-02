// Core Phase 8: what the upload server accepts, and what it stores.
import assert from 'node:assert/strict';
import sharp from 'sharp';
import {boundedForm,imageType,prepareUpload,saveUpload,tokenHash,uploadFailure} from '../lib/core/guest-upload-server.ts';
const ID='00000000-0000-4000-8000-000000000001',jpg=await sharp({create:{width:40,height:30,channels:3,background:'red'}}).withExif({IFD0:{Copyright:'SECRET'}}).jpeg().toBuffer();
const form=(o={},photos=[])=>{const f=new FormData();for(const [k,v] of Object.entries({submission_id:ID,name:'Sam',note:'hi',...o}))f.append(k,v);for(const p of photos)f.append('photos',p);return f;};
const pic=(b=jpg,type='image/jpeg')=>new File([b],'a.jpg',{type});
assert.equal(tokenHash('short'),null);assert.equal(tokenHash(null),null);assert.match(tokenHash('a'.repeat(32)),/^[0-9a-f]{64}$/);
assert.equal(imageType(new TextEncoder().encode('<svg onload=1>')),null);
for(const [o,p] of [[{submission_id:'x'}],[{name:' '}],[{name:'x'.repeat(81)}],[{note:'x'.repeat(2001)}],[{note:''}],[{extra:'1'}],[{},Array(6).fill(pic())],[{},[pic(Buffer.from('<svg>'),'image/svg+xml')]],[{},[pic(jpg,'image/png')]],[{},[pic(Buffer.alloc(3*1024*1024+1,255))]],[{},[pic(Buffer.alloc(0))]]])await assert.rejects(()=>prepareUpload(form(o,p||[])),/./);
const two=form();two.append('name','Other');await assert.rejects(()=>prepareUpload(two),/check your name/);
const a=await prepareUpload(form({},[pic()])),b=await prepareUpload(form({note:'other'},[pic()]));assert.equal(a.photos.length,1);assert.notEqual(a.hash,b.hash);assert.equal(a.hash,(await prepareUpload(form({},[pic()]))).hash);
// A dishonest length is still counted as it arrives.
const big=new Request('http://x',{method:'POST',headers:{'content-type':'multipart/form-data; boundary=x'},body:new ReadableStream({pull(c){c.enqueue(new Uint8Array(1024*1024));}}),duplex:'half'});
await assert.rejects(()=>boundedForm(big),/4 MB/);await assert.rejects(()=>boundedForm(new Request('http://x',{method:'POST',body:'a'})),/upload page/);
const ok=await boundedForm(new Request('http://x',{method:'POST',body:form({},[pic()])}));assert.equal(ok.get('name'),'Sam');
// Stored photos are re-encoded with no camera details; a failure cleans up and releases; a lost reply does not.
const fake=o=>{const calls=[];return {calls,rpc:async(fn)=>{calls.push(fn);if(fn==='guest_upload_reserve'){const n=calls.filter(c=>c===fn).length;return n===1?{data:{id:'u',status:o.first||'reserved',attempt:'t',prefix:'p/l/u/t/'},error:null}:o.second;}if(fn==='guest_upload_publish')return {error:o.publish||null};return {error:null};},storage:{from:()=>({upload:async(p,d)=>{calls.push('upload '+p);calls.file=d;return {error:o.upload||null};},remove:async p=>{calls.push('remove '+p);return {};}})}};};
let d=fake({});await saveUpload(d,'h',a);assert.deepEqual([...d.calls],['guest_upload_reserve','upload p/l/u/t/0.jpg','guest_upload_publish']);assert.equal((await sharp(d.calls.file).metadata()).exif,undefined);
d=fake({first:'published'});await saveUpload(d,'h',a);assert.equal(d.calls.length,1);
d=fake({publish:{message:'x'},second:{data:null,error:{message:'guest_upload_busy'}}});await assert.rejects(()=>saveUpload(d,'h',a));assert.deepEqual(d.calls.slice(-2),['remove p/l/u/t/0.jpg','guest_upload_release']);
d=fake({publish:{message:'lost'},second:{data:null,error:{message:'guest_upload_closed'}}});await assert.rejects(()=>saveUpload(d,'h',a));assert.ok(!d.calls.some(c=>c.startsWith('remove')));
d=fake({publish:{message:'lost'},second:{data:{status:'published'},error:null}});await saveUpload(d,'h',a);assert.ok(!d.calls.some(c=>c.startsWith('remove')));
d=fake({second:{data:null,error:{message:'guest_upload_busy'}}});await assert.rejects(()=>saveUpload(d,'h',{...a,photos:[Buffer.from([255,216,255,0])]}),/could not be opened/);
assert.equal(uploadFailure({message:'guest_upload_closed'}).status,410);assert.doesNotMatch(uploadFailure({message:'relation secret'}).message,/relation/);
console.log('guest uploads: ok');
