import assert from 'node:assert/strict';
import sharp from 'sharp';
import {exifTime,validLocation,takenAt,readPhotoFacts} from '../lib/core/photo-metadata.ts';
import {photoMoments,metersBetween,MOMENT_GAP_MINUTES} from '../lib/core/photo-moments.ts';
import {learnedSite,jobForPhoto} from '../lib/core/capture-filing.ts';
import {photoFingerprint} from '../lib/core/photo-duplicates.ts';

// Reading a real file, and losing the details once it is re-encoded.
const jpg=await sharp({create:{width:40,height:30,channels:3,background:'#888'}}).withExif({
 IFD0:{Make:'Test'},IFD2:{DateTimeOriginal:'2026:06:14 09:05:00',OffsetTimeOriginal:'-05:00'},
 IFD3:{GPSLatitudeRef:'N',GPSLatitude:'30/1 30/1 0/1',GPSLongitudeRef:'W',GPSLongitude:'97/1 36/1 0/1'}}).jpeg().toBuffer();
const f=await readPhotoFacts(new Uint8Array(jpg));
assert.equal(f.local_time,'2026-06-14T09:05:00');assert.equal(f.offset,'-05:00');
assert.ok(Math.abs(f.location.latitude-30.5)<1e-6&&Math.abs(f.location.longitude+97.6)<1e-6);
assert.equal(takenAt(f,0),'2026-06-14T14:05:00.000Z','the camera\'s offset wins');
const plain=await readPhotoFacts(new Uint8Array(await sharp(jpg).jpeg().toBuffer()));
assert.deepEqual(plain,{local_time:null,offset:null,location:null},'re-encoding drops the details');
assert.deepEqual(await readPhotoFacts(new Uint8Array([1,2,3])),{local_time:null,offset:null,location:null});
assert.equal(exifTime('2026:02:30 09:05:00'),null);assert.equal(exifTime('0000:00:00 00:00:00'),null);assert.equal(exifTime('2026:06:14 25:00:00'),null);
assert.equal(validLocation({latitude:0,longitude:0}),null);assert.equal(validLocation({latitude:91,longitude:0}),null);
assert.equal(takenAt({local_time:'2026-06-14T09:05:00',offset:null,location:null},-300),'2026-06-14T14:05:00.000Z');
assert.equal(takenAt({local_time:'2026-06-14T09:05:00',offset:null,location:null},null),null);
assert.equal(takenAt({local_time:'2099-06-14T09:05:00',offset:null,location:null},0),null,'a wrong camera clock');

// Visits.
const P=(id,t,location=null,project_id='j')=>({id,project_id,taken_at:t&&'2026-06-14T'+t+':00Z',location});
const A={latitude:30.5,longitude:-97.6},B={latitude:30.51,longitude:-97.6};
assert.equal(MOMENT_GAP_MINUTES,90);assert.ok(Math.abs(metersBetween(A,B)-1112)<3);
assert.equal(photoMoments([P('a','08:00'),P('b','09:30')]).length,1);
assert.equal(photoMoments([P('a','08:00'),P('b','09:31')]).length,2);
assert.equal(photoMoments([P('a','08:00',A),P('b','08:05',B)]).length,2);
assert.equal(photoMoments([P('a','08:00'),P('b','08:05',null,'k')]).length,2);
assert.equal(photoMoments([P('a',null)]).length,0);

// The job.
const near=(m)=>({latitude:30.5+m/111195,longitude:-97.6});
assert.equal(learnedSite([A,A]),null);assert.deepEqual(learnedSite([A,A,A]),A);
assert.equal(learnedSite([A,B,{latitude:31,longitude:-97}]),null,'scattered photos teach nothing');
const sites=[{project_id:'a',location:A},{project_id:'b',location:B}];
assert.equal(jobForPhoto(near(100),sites,'b'),'a');assert.equal(jobForPhoto(near(500),sites,'b'),null);
assert.equal(jobForPhoto(null,sites,'b'),null);assert.equal(jobForPhoto(A,[],'b'),null);
const close=[{project_id:'a',location:A},{project_id:'c',location:near(100)}];
assert.equal(jobForPhoto(near(40),close,'b'),null,'two jobs fit: leave it');
assert.equal(jobForPhoto(near(40),close,'c'),'c','the person\'s pick wins a tie');

// Exact copies.
assert.equal(await photoFingerprint(new Blob([jpg])),await photoFingerprint(new Blob([jpg])));
assert.notEqual(await photoFingerprint(new Blob([jpg])),await photoFingerprint(new Blob([Buffer.concat([jpg,Buffer.from([0])])])));
// Small copies: smaller, upright, no details, photos only.
const {renderDisplayCopy,Unsupported,isCopySize}=await import('../lib/core/photo-display-copies-server.ts');
const tall=await sharp({create:{width:800,height:400,channels:3,background:'#888'}}).withMetadata({orientation:6}).jpeg().toBuffer();
const m=await sharp(await renderDisplayCopy(new Uint8Array(tall),'thumb')).metadata();
assert.deepEqual([m.format,m.width,m.height],['webp',120,240]);
const c=await readPhotoFacts(new Uint8Array(await renderDisplayCopy(new Uint8Array(jpg),'thumb')));assert.equal(c.location,null);
for(const bad of [Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>'),Buffer.from('nope')])await assert.rejects(()=>renderDisplayCopy(new Uint8Array(bad),'thumb'),Unsupported);
assert.equal(isCopySize('constructor'),false);
console.log('field captures: ok');
