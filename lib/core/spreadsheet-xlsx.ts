// Adapted from LifePath lib/spreadsheet-xlsx.ts @ f664ba8
// Reads and writes the Excel files. Server only.
import {inflateRawSync} from "node:zlib";
import ExcelJS from "exceljs";
import JSZip from "jszip";
import zipStream from "exceljs/lib/utils/zip-stream.js";
import {SHEETS,ID_HEADER,CHECK_HEADER,ROUNDTRIP_VERSION,MAX_ROWS_PER_SHEET,MAX_ROWS_TOTAL,rowFingerprint,sheetByLabel,normalizeCell,type SheetConfig,type UploadedRow} from "./spreadsheet-roundtrip";

// exceljs hands each part to JSZip as a string, which JSZip encodes in separate blocks: an emoji straddling a block edge
// came out broken. Encoding each whole part first avoids the split. Patched once per process.
const whole=Symbol.for("buildpath.exceljs.wholeUtf8");
type Writer={append:(d:unknown,o:{base64?:boolean})=>unknown;[whole]?:true};
const proto=zipStream.ZipWriter.prototype as unknown as Writer;
if(!proto[whole]){
 const append=proto.append;
 proto.append=function(d,o){return append.call(this,typeof d==="string"&&!o.base64?Buffer.from(d,"utf8"):d,o);};
 proto[whole]=true;
}

export class WorkbookError extends Error{}
export const MAX_UPLOAD_BYTES=4*1024*1024; // Vercel functions accept request bodies up to 4.5 MB.
const MAX_UNZIPPED=40*1024*1024,META="_buildpath",CELL_LIMIT=32767;
const README=["How this spreadsheet works","","Each tab is one kind of record. Yellow cells are blank in BuildPath: fill in what you know and leave the rest.",
 "Grey columns are read only. Keep the hidden first two columns: they tell BuildPath which record each row is.",
 "To add a record, type it on an empty row at the bottom. Job, Change orders, Daily logs and Vendors only take changes to existing rows.",
 "Write dates as YYYY-MM-DD, like 2026-08-23.","","When you upload it, BuildPath shows every change before saving anything:",
 " - nothing is deleted: clearing a cell or removing a row changes nothing"," - locked values, sent change orders and final logs never change",
 " - replacing a confirmed value, or one changed since this file was made, needs your tick"," - every import can be undone",
 "","Vendor tax IDs and payment details are not included.",`Upload files up to 4 MB, ${MAX_ROWS_PER_SHEET} rows per tab and ${MAX_ROWS_TOTAL} in all.`];
const solid=(argb:string)=>({type:"pattern" as const,pattern:"solid" as const,fgColor:{argb}});
const letter=(n:number)=>{let s="";for(;n>0;n=Math.floor((n-1)/26))s=String.fromCharCode(65+(n-1)%26)+s;return s;};

export type ExportSheet={config:SheetConfig;rows:{id:string;values:Record<string,string>}[]};
export async function buildWorkbook(sheets:ExportSheet[],scope:string,at:Date):Promise<Uint8Array>{
 const wb=new ExcelJS.Workbook();wb.creator="BuildPath";wb.created=at;
 const intro=wb.addWorksheet("Read me");intro.getColumn(1).width=100;
 README.forEach((line,i)=>{const c=intro.getCell(i+1,1);c.value=line;c.alignment={wrapText:true};if(!i)c.font={bold:true,size:14};});
 for(const {config,rows} of sheets){
  const ws=wb.addWorksheet(config.label,{views:[{state:"frozen",xSplit:2,ySplit:1}]});
  ws.columns=[{header:ID_HEADER,width:38,hidden:true},{header:CHECK_HEADER,width:18,hidden:true},...config.fields.map(f=>({header:f.label,width:f.kind==="long"?40:20,style:f.kind==="date"?{numFmt:"@"}:{}}))];
  ws.getRow(1).font={bold:true};
  config.fields.forEach((f,i)=>{ws.getCell(1,i+3).fill=solid(f.readOnly?"FFE7E6E3":"FFE8EFE6");});
  for(const row of rows){
   // Text cells stay text, so a value that looks like a formula is never worked out.
   const long=config.fields.some(f=>(row.values[f.key]||"").length>CELL_LIMIT);
   const added=ws.addRow([row.id,long?"":rowFingerprint(config,row.values),...config.fields.map(f=>{const v=row.values[f.key]||"";return v&&v.length<=CELL_LIMIT?v:null;})]);
   config.fields.forEach((f,i)=>{
    const c=added.getCell(i+3);if(f.kind==="long")c.alignment={wrapText:true,vertical:"top"};
    if((row.values[f.key]||"").length>CELL_LIMIT)c.note="Too long for Excel. Leaving this blank keeps the saved value.";
   });
  }
  if(rows.length)config.fields.forEach((f,i)=>{
   if(f.readOnly)return;const col=letter(i+3);
   ws.addConditionalFormatting({ref:`${col}2:${col}${rows.length+1}`,rules:[{type:"expression",priority:1,formulae:[`LEN(TRIM(${col}2))=0`],style:{fill:{type:"pattern",pattern:"solid",bgColor:{argb:"FFFFF2CC"}}}}]});
  });
 }
 const meta=wb.addWorksheet(META,{state:"veryHidden"});meta.addRow(["version",ROUNDTRIP_VERSION]);meta.addRow(["scope",scope]);
 return new Uint8Array(await wb.xlsx.writeBuffer());
}

type Cell=string|Date|number|null;
function cellValue(v:unknown):Cell{
 if(v===null||v===undefined)return null;
 if(v instanceof Date||typeof v==="number"||typeof v==="string")return v;
 if(typeof v==="boolean")return v?"true":"false";
 const o=v as Record<string,unknown>;
 if(Array.isArray(o.richText))return o.richText.map((p:{text?:string})=>p?.text??"").join("");
 if("result" in o)return cellValue(o.result);
 if("text" in o)return cellValue(o.text);
 return null;
}
const forKind=(kind:string,v:Cell):unknown=>kind==="date"&&typeof v==="number"&&v>20000&&v<80000?new Date(Math.round((v-25569)*86400000)):v??"";

async function open(bytes:Uint8Array):Promise<ExcelJS.Workbook>{
 if(bytes.byteLength>MAX_UPLOAD_BYTES)throw new WorkbookError("Choose a file under 4 MB.");
 const notExcel="This file is not an Excel workbook (.xlsx). Save it as .xlsx and try again.";
 let zip:JSZip;try{zip=await JSZip.loadAsync(bytes);}catch{throw new WorkbookError(notExcel);}
 // Unzip to count, stopping at the limit: the size a file claims for itself can be wrong.
 let left=MAX_UNZIPPED;
 for(const f of Object.values(zip.files)){
  const d=(f as unknown as {_data?:{compressedContent?:Uint8Array;compression?:{magic?:string}}})._data;
  if(!d?.compressedContent?.length)continue;
  try{left-=d.compression?.magic==="\x00\x00"?d.compressedContent.length:inflateRawSync(d.compressedContent,{maxOutputLength:Math.max(left,1)}).length;}
  catch{left=-1;}
  if(left<0)throw new WorkbookError("This workbook is too large to read. Remove extra tabs or images and try again.");
 }
 const wb=new ExcelJS.Workbook();
 try{await wb.xlsx.load(bytes as unknown as Parameters<typeof wb.xlsx.load>[0]);}catch{throw new WorkbookError(notExcel);}
 return wb;
}
const tooMany=()=>new WorkbookError(`Import up to ${MAX_ROWS_PER_SHEET.toLocaleString("en-US")} rows per tab and ${MAX_ROWS_TOTAL.toLocaleString("en-US")} in all. Split the file and try again.`);

export type ReadSheets={config:SheetConfig;rows:UploadedRow[]}[];
/** A file BuildPath exported. `scope` is the job or company it must have come from. */
export async function readWorkbook(bytes:Uint8Array,allowed:readonly SheetConfig[],scope:string):Promise<{sheets:ReadSheets;warnings:string[]}>{
 const wb=await open(bytes),warnings:string[]=[],sheets:ReadSheets=[];let total=0,version:number|null=null,from="";
 const meta=wb.getWorksheet(META);
 meta?.eachRow(r=>{const k=cellValue(r.getCell(1).value);if(k==="version")version=Number(cellValue(r.getCell(2).value))||null;if(k==="scope")from=String(cellValue(r.getCell(2).value)??"");});
 if(!meta)throw new WorkbookError("This file was not exported from BuildPath. Start from a BuildPath export, or choose Buildertrend or JobTread.");
 if(from&&from!==scope)throw new WorkbookError("This file was exported from a different job or company. Open that one and upload it there.");
 wb.eachSheet(ws=>{
  if(ws.name==="Read me"||ws.name===META)return;
  const config=sheetByLabel(ws.name);
  if(!config||!allowed.includes(config)){warnings.push(`The tab “${ws.name}” is not imported here, so it was skipped.`);return;}
  const cols=new Map<string,number>();
  ws.getRow(1).eachCell((c,i)=>{const l=String(cellValue(c.value)??"").trim().toLowerCase();if(l&&!cols.has(l))cols.set(l,i);});
  const idCol=cols.get(ID_HEADER.toLowerCase()),checkCol=cols.get(CHECK_HEADER.toLowerCase());
  const have=config.fields.flatMap(f=>{const c=cols.get(f.label.toLowerCase());return c?[[f,c] as const]:[];});
  if(!idCol||!have.length){warnings.push(`${config.label}: the headings or the hidden ID column were changed, so this tab was skipped.`);return;}
  const rows:UploadedRow[]=[];
  ws.eachRow({includeEmpty:false},(row,n)=>{
   if(n===1)return;
   if(rows.length>=MAX_ROWS_PER_SHEET||total>=MAX_ROWS_TOTAL)throw tooMany();
   const values=Object.fromEntries(have.map(([f,c])=>[f.key,normalizeCell(f,forKind(f.kind,cellValue(row.getCell(c).value)))]));
   const id=String(cellValue(row.getCell(idCol).value)??"").trim();
   if(!id&&!Object.values(values).some(Boolean))return;
   rows.push({rowNumber:n,id,check:checkCol&&version===ROUNDTRIP_VERSION?String(cellValue(row.getCell(checkCol).value)??"").trim():"",values,provided:have.map(([f])=>f.key)});total++;
  });
  sheets.push({config,rows});
 });
 if(!sheets.length)throw new WorkbookError("No tabs to import were found.");
 return {sheets,warnings};
}

/** Plain rows from any .xlsx or .csv, for Buildertrend and JobTread exports. */
export type Grid={name:string;rows:unknown[][]};
export async function readGrids(bytes:Uint8Array,fileName:string):Promise<Grid[]>{
 if(bytes.byteLength>MAX_UPLOAD_BYTES)throw new WorkbookError("Choose a file under 4 MB.");
 if(/\.csv$/i.test(fileName)){
  const rows=parseCsv(new TextDecoder().decode(bytes));
  if(rows.length>MAX_ROWS_PER_SHEET+20)throw tooMany();
  return [{name:fileName.replace(/\.csv$/i,""),rows}];
 }
 const out:Grid[]=[];let total=0;
 (await open(bytes)).eachSheet(ws=>{
  const rows:unknown[][]=[];
  ws.eachRow({includeEmpty:false},r=>{
   if(rows.length>=MAX_ROWS_PER_SHEET+20||total++>=MAX_ROWS_TOTAL)throw tooMany();
   const cells:unknown[]=[];r.eachCell({includeEmpty:false},(c,i)=>{if(i<=200)cells[i-1]=cellValue(c.value);});
   rows.push(Array.from(cells,c=>c??""));
  });
  out.push({name:ws.name,rows});
 });
 return out;
}
export function parseCsv(text:string):string[][]{
 const rows:string[][]=[];let row:string[]=[],cell="",quoted=false;
 const s=text.replace(/^﻿/,"");
 for(let i=0;i<s.length;i++){
  const c=s[i];
  if(quoted){if(c==='"'){if(s[i+1]==='"'){cell+='"';i++;}else quoted=false;}else cell+=c;}
  else if(c==='"'&&!cell)quoted=true;
  else if(c===","){row.push(cell);cell="";}
  else if(c==="\n"||c==="\r"){if(c==="\r"&&s[i+1]==="\n")i++;row.push(cell);rows.push(row);row=[];cell="";}
  else cell+=c;
 }
 if(cell||row.length){row.push(cell);rows.push(row);}
 return rows.filter(r=>r.some(x=>x.trim()));
}
export {SHEETS};
