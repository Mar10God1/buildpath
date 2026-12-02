// The rules of the spreadsheet round trip (lib/core/spreadsheet-roundtrip.ts).
import assert from 'node:assert/strict';
import {SHEETS,sheetByLabel,savedRecord,planSheet,rowFingerprint,editColumns,newRowColumns,normalizeCell} from '../lib/core/spreadsheet-roundtrip.ts';
import {LOCKABLE,lockPaths} from '../lib/core/field-locks.ts';
const id='00000000-0000-4000-8000-0000000000a1',sheet=k=>SHEETS.find(s=>s.key===k);
const row=(s,saved,edits={},o={})=>({rowNumber:2,id,check:rowFingerprint(s,saved.values),values:{...saved.values,...edits},provided:s.fields.map(x=>x.key),...o});
const plan=(s,saved,edits,o)=>planSheet(s,[row(s,saved,edits,o)],new Map([[id,saved]])).rows[0];
const add0=values=>planSheet(sheet('schedule'),[{rowNumber:9,id:'',check:'',values,provided:['name']}],new Map()).rows[0];
const co=sheet('companies'),co1=savedRecord(co,{name:'ABC',company_type:null,confidence_scores:{name:{s:5}}});

// Nothing changed; a blank filled; a low value replaced; a cleared cell keeps the saved value.
assert.equal(plan(co,co1).status,'unchanged');
assert.deepEqual(plan(co,co1,{company_type:'sub'}).changes.map(c=>[c.kind,c.selected]),[['fill',true]]);
assert.deepEqual(plan(co,co1,{name:'ABC Inc'}).changes.map(c=>[c.kind,c.confirmed,c.selected]),[['overwrite',false,true]]);
let r=plan(co,co1,{name:''});assert.equal(r.changes.length,0);assert.match(r.notes[0],/saved value is kept/);
// 9 or higher starts unticked, through a record default too; so does a table without scores.
assert.equal(plan(co,savedRecord(co,{name:'ABC',confidence_scores:{name:{s:9}}}),{name:'X'}).changes[0].selected,false);
assert.equal(plan(co,savedRecord(co,{name:'ABC',confidence_scores:{'*':{s:9}}}),{name:'X'}).changes[0].selected,false);
const sc=sheet('schedule');assert.equal(plan(sc,savedRecord(sc,{name:'Framing'}),{name:'X'}).changes[0].confirmed,true);
// Changed since the export, or no row check: unticked.
for(const check of ['0000000000000000',''])assert.equal(plan(co,co1,{company_type:'sub'},{check}).changes[0].selected,false);
// Locked: never offered, whatever the lock covers.
for(const [table,fields] of Object.entries(LOCKABLE))for(const field of Object.keys(fields)){
 const s=SHEETS.find(x=>x.table===table);
 for(const col of lockPaths(table,field)){const x=s?.fields.find(y=>y.key===col);if(!x||x.readOnly)continue;
  const p=plan(s,savedRecord(s,{status:'draft',[col]:null},[field]),{[col]:x.kind==='number'?'5':x.kind==='date'?'2026-01-02':'new'});
  assert.equal(p.changes.length,0,table+'.'+col);assert.match(p.notes.join(),/locked/);}
}
// Read-only columns, unknown, repeated and foreign IDs change nothing.
const t=sheet('timeline'),t1=savedRecord(t,{title:'Pour',event_type:'project',start_at:'2026-03-02T12:00:00+00:00',status:'planned',confidence_scores:{}});
assert.equal(t1.values.start_at,'2026-03-02');
r=plan(t,t1,{status:'done'});assert.equal(r.changes.length,0);assert.match(r.notes[0],/can't be changed/);
assert.deepEqual(editColumns(t,[{field:'status',to:'done'},{field:'project_id',to:id},{field:'title',to:'New'}]),{title:'New'});
assert.equal(planSheet(co,[row(co,co1)],new Map()).rows[0].status,'missing');
assert.equal(plan(co,co1,{},{id:'zzz'}).status,'error');
assert.deepEqual(planSheet(co,[row(co,co1),row(co,co1,{name:'Z'},{rowNumber:3})],new Map([[id,co1]])).rows.map(x=>x.status),['unchanged','error']);
// Sent change orders and final logs never change.
for(const status of ['sent','approved'])assert.equal(plan(sheet('change_orders'),savedRecord(sheet('change_orders'),{title:'A',status,confidence_scores:{}}),{title:'B'}).changes.length,0);
assert.equal(add0({name:'Roof'}).status,'error');
// Bad values stop the row.
assert.equal(plan(t,t1,{start_at:'2026-02-30'}).status,'error');
r=plan(t,t1,{end_at:'2026-01-01'});assert.equal(r.status,'error');assert.equal(r.changes.some(c=>c.selected),false);
assert.equal(plan(sc,savedRecord(sc,{name:'a'}),{percent_complete:'120'}).status,'error');
// New rows: only where allowed, with what they need.
const add=(s,values)=>planSheet(s,[{rowNumber:9,id:'',check:'',values,provided:s.fields.map(x=>x.key)}],new Map()).rows[0];
assert.equal(add(co,{name:'New Co'}).status,'new');assert.equal(add(co,{company_type:'sub'}).status,'error');
assert.equal(add(sheet('change_orders'),{title:'x'}).status,'error');assert.equal(add(co,{}),undefined);
assert.deepEqual(newRowColumns(sheet('people'),{first_name:'Dana',email:'D@EXAMPLE.INVALID'}),{first_name:'Dana',email:'d@example.invalid'});
// Money as people type it; a value that is not a number is left alone to be reported.
const n=x=>normalizeCell({key:'a',label:'A',kind:'number'},x);
assert.deepEqual([n('$4,250.00'),n('(300)'),n(12.5),n('1,2,3'),n('abc')],['4250','-300','12.5','1,2,3','abc']);
// The approval names the old value, so it no longer matches after the saved value moves.
const k=v=>plan(co,savedRecord(co,{name:v,confidence_scores:{}}),{name:'Z'}).changes[0].key;assert.notEqual(k('A'),k('B'));
// Tax and payment details never leave in a spreadsheet.
assert.ok(!sheet('vendors').fields.some(x=>/ein|tax|payment|remit/.test(x.key)));assert.ok(sheetByLabel(' job '));
console.log('spreadsheet round trip: ok');
