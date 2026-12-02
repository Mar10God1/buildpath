// Excel files out and back, Buildertrend and JobTread lists, and where facts came from.
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import JSZip from 'jszip';
import {SHEETS,savedRecord,planSheet,recordValues} from '../lib/core/spreadsheet-roundtrip.ts';
import {buildWorkbook,readWorkbook,readGrids,parseCsv} from '../lib/core/spreadsheet-xlsx.ts';
import {detectList,planExport} from '../lib/core/import-matching.ts';
import {factSource,excerptAround} from '../lib/core/fact-source.ts';
const id=n=>'00000000-0000-4000-8000-0000000000'+n,J=id('b1'),sheet=k=>SHEETS.find(s=>s.key===k);
const job=SHEETS.filter(s=>s.scope!=='organization'),org=SHEETS.filter(s=>s.scope==='organization');
const row={id:J,name:'=1+1 😀 '+'é'.repeat(40),address:null,city:'Austin',baseline_start:'2026-01-02',original_budget:1250.5,status:'active'};
const pr=sheet('job'),saved=new Map([[J,savedRecord(pr,row)]]);
const bytes=await buildWorkbook(job.map(config=>({config,rows:config===pr?[{id:J,values:recordValues(pr,row)}]:[]})),J,new Date());
// Untouched: nothing to change.
let r=await readWorkbook(bytes,job,J);assert.deepEqual(r.warnings,[]);
const only=(x)=>planSheet(pr,x.sheets.find(s=>s.config===pr).rows,saved).rows[0];
assert.equal(only(r).status,'unchanged');assert.equal(only(r).changedSinceExport,false);
// Edited in Excel, with a real date cell.
const edit=async fn=>{const wb=new ExcelJS.Workbook();await wb.xlsx.load(bytes);fn(wb);return new Uint8Array(await wb.xlsx.writeBuffer());};
const col=(ws,l)=>{let n;ws.getRow(1).eachCell((c,i)=>{if(c.value===l)n=i;});return n;};
r=await readWorkbook(await edit(wb=>{const w=wb.getWorksheet('Job');w.getCell(2,col(w,'Address')).value='1 Main';w.getCell(2,col(w,'End date')).value=new Date('2026-05-06');w.getCell(2,col(w,'City')).value=null;}),job,J);
assert.deepEqual(only(r).changes.map(c=>[c.field,c.to]),[['address','1 Main'],['target_finish','2026-05-06']]);
// Another job's file, a file not from here, a file that is not Excel, and one that unzips too big.
await assert.rejects(()=>readWorkbook(bytes,job,id('b2')),/different job/);
await assert.rejects(()=>readWorkbook(new TextEncoder().encode('hi'),job,J),/not an Excel/);
await assert.rejects(async()=>readWorkbook(await edit(wb=>wb.removeWorksheet(wb.getWorksheet('_buildpath').id)),job,J),/not exported/);
const z=new JSZip();z.file('xl/a.xml','0'.repeat(45e6));
await assert.rejects(async()=>readWorkbook(await z.generateAsync({type:'uint8array',compression:'DEFLATE'}),job,J),/too large/);
// Company tabs are not read into a job.
r=await readWorkbook(await edit(wb=>wb.addWorksheet('Companies')),job,J);assert.match(r.warnings.join(),/Companies/);

assert.deepEqual(parseCsv('﻿a,"b, ""x""\ny"\r\n1,2\n\n'),[['a','b, "x"\ny'],['1','2']]);
const csv=async(text,allowed,map)=>{const [g]=await readGrids(new TextEncoder().encode(text),'x.csv');const f=detectList(g.rows,allowed);return f&&{key:f.config.key,rows:planExport(g.rows,f,map).rows};};
// A schedule: a blank is filled, a saved value starts unticked, a new item is offered.
const sc=sheet('schedule'),S=new Map([[id('01'),savedRecord(sc,{name:'Framing',planned_start:'2026-01-05',planned_finish:'2026-01-09',percent_complete:0})]]);
let p=await csv('My Company\nTitle,Assigned To,Start Date,End Date,Progress\nFraming,ABC,01/05/2026,1/10/26,50%\nRoof,,Jan 12 2026,"January 15, 2026",\nRoof,,Jan 12 2026,Jan 15 2026,\n',job,S);
assert.equal(p.key,'schedule');
assert.deepEqual(p.rows[0].changes.map(c=>[c.field,c.to,c.selected]),[['trade','ABC',true],['planned_finish','2026-01-10',false],['percent_complete','50',false]]);
assert.equal(p.rows[1].status,'new');assert.equal(p.rows[1].values.planned_finish,'2026-01-15');assert.match(p.rows[2].notes[0],/repeats/);
// Companies by name; two that look alike are never guessed between.
const cc=sheet('companies'),C=n=>savedRecord(cc,{name:n,confidence_scores:{}});
p=await csv('Company Name,Trade\n"ABC Electric, Inc.",Electrical\nNew Co,Roofing\n',org,new Map([[id('01'),C('ABC Electric LLC')]]));
assert.deepEqual(p.rows.map(x=>[x.status,x.changes.map(c=>c.field)]),[['update',['company_type']],['new',[]]]);
p=await csv('Company Name,Trade\nABC Electric,Electrical\n',org,new Map([[id('01'),C('ABC Electric LLC')],[id('02'),C('ABC Electric Inc')]]));
assert.match(p.rows[0].notes[0],/More than one/);
// Change orders by number, drafts only; an unknown one is not added.
const ch=sheet('change_orders'),D=st=>new Map([[id('01'),savedRecord(ch,{number:4,title:'Deck',amount:null,status:st,confidence_scores:{}})]]);
p=await csv('CO #,Title,Owner Price\nCO-0004,Deck,"$1,200.00"\n9,X,5\n',job,D('draft'));
assert.deepEqual(p.rows[0].changes.map(c=>[c.field,c.to]),[['amount','1200']]);assert.equal(p.rows[1].status,'missing');
assert.equal((await csv('CO #,Title,Owner Price\n4,Deck,5\n',job,D('approved'))).rows[0].changes.length,0);
assert.equal(await csv('Foo,Bar\n1,2\n',job,new Map()),null);

const pages=[{num:1,text:'Contract'},{num:2,text:'Total due  $4,250.00 by Jan 5, 2026.'}];
assert.deepEqual(factSource('$4,250.00',pages,true),{source_page:2,source_excerpt:'$4,250.00',match_status:'exact'});
assert.equal(factSource('total due $4,250.00',pages,true).match_status,'approximate');
assert.deepEqual(factSource('made up words',pages,true),{source_page:null,source_excerpt:'made up words',match_status:'not_found'});
assert.equal(factSource('Contract',pages,false).source_page,null);assert.equal(factSource('',pages,true).match_status,null);
assert.match(excerptAround('Jan 5, 2026',pages),/by Jan 5/);
console.log('spreadsheet files: ok');
