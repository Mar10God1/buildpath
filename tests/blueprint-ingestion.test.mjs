// Blueprint ingestion, Phase 1: the internal shapes, the adapter registry, the PDF splitter and the pipeline,
// run against a store in memory. Nothing here touches Supabase or Claude.
import assert from 'node:assert/strict';
import {PDFDocument} from 'pdf-lib';
import {BlueprintSet,UploadRequest,inSetFolder,contentTypeFor,disciplineFromSheetNumber,formatFromFileName,rawSetPath,setFromRow,sheetFromRow,sheetPath} from '../lib/ingestion/core/schema.ts';
import {availableProviders,resolveAdapter} from '../lib/ingestion/core/registry.ts';
import {openPdf,splitPages} from '../lib/ingestion/processors/pdfSplitter.ts';
import {processSet} from '../lib/ingestion/core/pipeline.ts';
import {planFileProblem,checkSheetEdit} from '../lib/ingestion/client.ts';
import {normalizeTitleBlock} from '../lib/ingestion/processors/titleBlockOcr.ts';

const id=x=>'00000000-0000-4000-8000-0000000000'+x,[ORG,JOB,SET]=['a1','b1','d1'].map(id);
// Shapes
assert.equal(formatFromFileName('Permit Set.PDF'),'pdf');assert.equal(formatFromFileName('tower.rvt'),'rvt');assert.equal(formatFromFileName('notes.docx'),null);
assert.equal(contentTypeFor('pdf'),'application/pdf');assert.equal(contentTypeFor('dwg'),'application/octet-stream');
for(const [n,d] of [['A-101','Architectural'],['S-201','Structural'],['M-001','MEP'],['E2.1','MEP'],['P-1','MEP'],['FP-100','MEP'],['C-3','Civil'],['L1','Landscape'],['G-001','Other'],['12','Other']])assert.equal(disciplineFromSheetNumber(n),d,n);
assert.ok(rawSetPath(JOB,SET,'pdf').startsWith(JOB+'/'+SET+'/'),'files are kept under the job, then the set');assert.equal(sheetPath(JOB,SET,7),`${JOB}/${SET}/sheets/0007.pdf`);
assert.equal(UploadRequest.safeParse({projectId:JOB,fileName:'a.pdf',fileSize:5}).success,true);
assert.equal(UploadRequest.safeParse({projectId:JOB,fileName:'a.pdf',fileSize:201*1024*1024}).success,false,'over 200 MB is refused');
assert.equal(UploadRequest.safeParse({projectId:'nope',fileName:'a.pdf',fileSize:5}).success,false);
const setRow={id:SET,organization_id:ORG,project_id:JOB,source_provider:'upload',external_set_id:null,name:'Permit set',status:'pending',file_format:'pdf',raw_file_path:rawSetPath(JOB,SET,'pdf'),file_name:'Permit set.pdf',file_size:'1234',error:null,processing_started_at:null,synced_at:null,metadata:{}};
const set0=setFromRow(setRow);assert.equal(set0.tenantId,ORG);assert.equal(set0.fileSize,1234);assert.equal(BlueprintSet.safeParse({...set0,status:'done'}).success,false);
assert.throws(()=>sheetFromRow({id:id('e1'),set_id:SET,sheet_number:'',discipline:'Other',file_format:'pdf',raw_file_path:'x',title_block_status:'pending'}),'a sheet needs a number');
// What the browser refuses before sending anything
assert.equal(planFileProblem({name:'set.pdf',size:10}),null);assert.match(planFileProblem({name:'notes.docx',size:10}),/PDF, DWG/);
assert.match(planFileProblem({name:'set.pdf',size:0}),/empty/);assert.match(planFileProblem({name:'set.pdf',size:201*1024*1024}),/200 MB/);
assert.deepEqual(checkSheetEdit({sheetNumber:' A-101 ',sheetTitle:'First  Floor Plan ',discipline:'Architectural',revision:' Rev 2'}),{ok:true,value:{sheetNumber:'A-101',sheetTitle:'First Floor Plan',discipline:'Architectural',revision:'Rev 2'}});
assert.equal(checkSheetEdit({sheetNumber:'  ',sheetTitle:'x',discipline:'Other',revision:''}).ok,false,'a sheet needs a number');assert.equal(checkSheetEdit({sheetNumber:'A1',sheetTitle:'',discipline:'Plumbing',revision:''}).ok,false);
// A file belongs to a set only when it is inside that set's folder.
assert.ok(inSetFolder(sheetPath(JOB,SET,3),JOB,SET));assert.ok(inSetFolder(rawSetPath(JOB,SET,'dwg'),JOB,SET));
for(const bad of [null,'',`${ORG}/${SET}/source.pdf`,`${JOB}/${ORG}/sheets/0001.pdf`,`${JOB}/${SET}/../${ORG}/source.pdf`,`${JOB}/${SET}//x.pdf`,`${JOB}/${SET}/`,`${JOB}/${SET}`])assert.equal(inSetFolder(bad,JOB,SET),false,String(bad));
// Registry
assert.deepEqual(availableProviders(),['upload']);assert.equal(resolveAdapter('upload').providerName,'upload');
assert.equal(resolveAdapter('procore'),null,'a source that is not built yet');assert.equal(resolveAdapter('../etc'),null);
// Title blocks
assert.deepEqual(normalizeTitleBlock({sheet_number:' A-101 ',sheet_title:'First  Floor Plan',discipline:'Other',revision:'Rev 2',revision_date:''}),{sheetNumber:'A-101',sheetTitle:'First Floor Plan',discipline:'Architectural',revision:'Rev 2',revisionDate:null});
assert.equal(normalizeTitleBlock({sheet_number:'',sheet_title:'x',discipline:'Other',revision:'',revision_date:null}),null,'no sheet number, nothing read');
// Splitter
async function pdf(pages){const d=await PDFDocument.create();for(let i=0;i<pages;i++)d.addPage([2592,1728]).drawText('Sheet '+(i+1));return d.save();}
const three=await pdf(3);let seen=[];
for await(const p of splitPages(await openPdf(three),new Set([2]))){seen.push(p.pageNumber);assert.equal(p.pageCount,3);assert.equal((await PDFDocument.load(p.bytes)).getPageCount(),1);assert.equal(p.widthPt,2592);}
assert.deepEqual(seen,[1,3],'pages already split are skipped');
await assert.rejects(()=>openPdf(new TextEncoder().encode('not a pdf')),/could not be read as a PDF/);

// Pipeline, with a store in memory
function memory(row,file){
 const s={set:setFromRow(row),files:new Map([[row.raw_file_path,file]]),sheets:[],puts:0,downloads:0};
 s.store={
  getSet:async()=>s.set,
  patchSet:async(_,p)=>{s.set={...s.set,...p};},
  download:async p=>{s.downloads++;if(!s.files.has(p))throw new Error('The uploaded file could not be found.');return s.files.get(p);},
  putFile:async(p,b)=>{s.puts++;s.files.set(p,b);},
  signedUrl:async p=>'https://files.invalid/'+p,
  listSheets:async()=>[...s.sheets].sort((a,b)=>a.pageNumber-b.pageNumber),
  addSheet:async d=>{if(s.sheets.some(x=>x.pageNumber===d.pageNumber))return;s.sheets.push(sheetFromRow({id:id('f'+s.sheets.length),set_id:d.setId,page_number:d.pageNumber,sheet_number:d.sheetNumber,discipline:'Other',file_format:d.fileFormat,raw_file_path:d.rawFileUrl,web_viewable_path:d.webViewableUrl,title_block_status:d.titleBlockStatus,metadata:d.metadata}));},
  saveTitleBlock:async(sh,status,b)=>{const i=s.sheets.findIndex(x=>x.id===sh.id);s.sheets[i]={...s.sheets[i],titleBlockStatus:status,...(b||{})};},
 };return s;}
const reader=async url=>{const n=Number(url.match(/(\d+)\.pdf$/)[1]);if(n===2)return null;if(n===3)throw new Error('busy');return {sheetNumber:'A-10'+n,sheetTitle:'Plan '+n,discipline:'Architectural',revision:'Rev 1',revisionDate:null};};
let m=memory(setRow,three),r=await processSet(m.store,SET,{reader});
assert.deepEqual(r,{status:'ready',sheets:3,unread:0});assert.equal(m.set.status,'ready');assert.equal(m.set.metadata.pageCount,3);assert.ok(m.set.syncedAt);
assert.deepEqual(m.sheets.map(x=>[x.pageNumber,x.sheetNumber,x.titleBlockStatus]),[[1,'A-101','read'],[2,'Page 2','unreadable'],[3,'Page 3','unreadable']],'an unreadable sheet keeps its page as its name');
assert.ok(m.sheets.every(x=>x.rawFileUrl.startsWith(JOB+'/'+SET+'/sheets/')&&x.webViewableUrl===x.rawFileUrl));
// Running it again changes nothing and stores nothing twice.
m.set={...m.set,status:'processing'};r=await processSet(m.store,SET,{reader});assert.equal(r.status,'ready');assert.equal(m.sheets.length,3);assert.equal(m.puts,3);assert.equal(m.downloads,1,'a finished split is not downloaded again');
// Out of time part-way: it says so, and the next run finishes the rest.
m=memory(setRow,await pdf(5));let t=0;r=await processSet(m.store,SET,{reader,budgetMs:2,now:()=>t++});
assert.equal(r.status,'processing');assert.ok(m.sheets.length<5&&m.sheets.length>0);assert.equal(m.set.status,'pending','an unfinished set is not marked ready');
r=await processSet(m.store,SET,{reader});assert.equal(r.status,'ready');assert.deepEqual(m.sheets.map(x=>x.pageNumber).sort(),[1,2,3,4,5]);assert.equal(m.puts,5);
// No reader set up: sheets are kept, named by page.
m=memory(setRow,three);r=await processSet(m.store,SET,{reader:null});assert.equal(r.status,'ready');assert.ok(m.sheets.every(x=>x.titleBlockStatus==='skipped'));
// A CAD file is one sheet, stored as it came.
const cad={...setRow,file_format:'dwg',raw_file_path:rawSetPath(JOB,SET,'dwg'),file_name:'Site Plan.dwg'};m=memory(cad,new Uint8Array(4));r=await processSet(m.store,SET,{reader});
assert.equal(r.status,'ready');assert.equal(m.sheets.length,1);assert.equal(m.sheets[0].sheetNumber,'Site Plan');assert.equal(m.sheets[0].webViewableUrl,null);assert.equal(m.downloads,0);
// A bad file fails the set with a reason a person can read.
m=memory(setRow,new TextEncoder().encode('junk'));r=await processSet(m.store,SET,{reader});assert.equal(r.status,'failed');assert.match(m.set.error,/could not be read as a PDF/);
m=memory(setRow,three);m.files.clear();r=await processSet(m.store,SET,{reader});assert.equal(m.set.status,'failed');assert.match(m.set.error,/could not be found/);
// A set pointed at another job's file is never read, whoever asks.
m=memory({...setRow,raw_file_path:`${ORG}/${SET}/source.pdf`},three);r=await processSet(m.store,SET,{reader});assert.equal(r.status,'failed');assert.equal(m.downloads,0);assert.equal(m.puts,0);assert.match(m.set.error,/not where it should be/);
// A sheet pointed at another job's file is never sent to be read.
m=memory(setRow,three);await processSet(m.store,SET,{reader:null});let asked=[];m.sheets=m.sheets.map((x,i)=>({...x,titleBlockStatus:'pending',rawFileUrl:i===0?`${ORG}/${SET}/sheets/0001.pdf`:x.rawFileUrl}));m.set={...m.set,status:'processing'};
r=await processSet(m.store,SET,{reader:async u=>{asked.push(u);return null;}});assert.equal(asked.length,2);assert.ok(asked.every(u=>u.includes(JOB+'/'+SET+'/')));assert.equal(m.sheets[0].titleBlockStatus,'unreadable');
console.log('PASS blueprint ingestion: shapes, registry, title blocks, splitter, pipeline');
