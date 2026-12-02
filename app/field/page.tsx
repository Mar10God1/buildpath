"use client";

import { useEffect, useRef, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import { existingCopy, fileCapture, fileDetails, jobSites } from "@/lib/core/capture-upload";
import { BuildPathLogo } from "@/components/buildpath-logo";

type Project={id:string;organization_id:string;name:string;city:string|null;state:string|null};
type Capture={id:string;submission_type:string;title:string|null;notes:string|null;media_type:string|null;amount:number|null;vendor_name:string|null;processing_status:string;created_at:string};

const types=[
 {key:"progress",icon:"◫",label:"Progress Photo",hint:"Document work in place"},
 {key:"receipt",icon:"$",label:"Receipt",hint:"Capture a field purchase"},
 {key:"invoice",icon:"▤",label:"Invoice",hint:"Capture billing evidence"},
 {key:"incident",icon:"!",label:"Incident",hint:"Describe what happened"},
 {key:"weather",icon:"☁",label:"Weather Delay",hint:"Record weather conditions and any stoppage"},
 {key:"delay",icon:"⚑",label:"Work Setback",hint:"Document rework, blocked access, or schedule issues"},
 {key:"safety",icon:"⚠",label:"Safety",hint:"Record an observation"},
 {key:"delivery",icon:"⇩",label:"Delivery",hint:"Document material delivery"},
 {key:"voice_note",icon:"●",label:"Voice Note",hint:"Talk instead of typing"},
 {key:"other",icon:"＋",label:"Other",hint:"Capture anything useful"}
] as const;

export default function FieldCapturePage(){
 const[project,setProject]=useState<Project|null>(null);
 const[canSubmit,setCanSubmit]=useState(false);
 const[checkingAccess,setCheckingAccess]=useState(true);
 const[captures,setCaptures]=useState<Capture[]>([]);
 const[type,setType]=useState<string>("progress");
 const[files,setFiles]=useState<File[]>([]);
 const[jobs,setJobs]=useState<Project[]>([]);
 const[picked,setPicked]=useState("");
 const[notes,setNotes]=useState("");
 const[title,setTitle]=useState("");
 const[amount,setAmount]=useState("");
 const[vendor,setVendor]=useState("");
 const[msg,setMsg]=useState("");
 const[busy,setBusy]=useState(false);
 const[recording,setRecording]=useState(false);
 const[shareLocation,setShareLocation]=useState(false);
 const recorder=useRef<MediaRecorder|null>(null);
 const speech=useRef<any>(null);
 const chunks=useRef<Blob[]>([]);

 async function load(){
  const s=createClient();const auth=await s.auth.getUser();
  if(!auth.data.user){window.location.href="/login?next="+encodeURIComponent(window.location.pathname+window.location.search);return}
  const wanted=new URLSearchParams(window.location.search).get("project");
  const pr=await s.from("projects").select("id,organization_id,name,city,state").order("created_at",{ascending:false});
  const list=(pr.data||[]) as Project[];setJobs(list);const p=list.find(x=>x.id===wanted)||list[0];
  if(!p){window.location.href="/setup";return}setProject(p);
  const permission=await s.rpc("project_permission_summary",{target_project:p.id});
  setCanSubmit(Boolean((permission.data as {submit_field?:boolean}|null)?.submit_field));
  setCheckingAccess(false);
  const cr=await s.from("field_submissions").select("id,submission_type,title,notes,media_type,amount,vendor_name,processing_status,created_at").eq("project_id",p.id).order("created_at",{ascending:false}).limit(8);
  if(!cr.error)setCaptures((cr.data||[]) as Capture[]);
 }
 useEffect(()=>{void load()},[]);

 async function startRecording(){
  try{
   const stream=await navigator.mediaDevices.getUserMedia({audio:true});
   const mr=new MediaRecorder(stream);chunks.current=[];
   mr.ondataavailable=e=>{if(e.data.size)chunks.current.push(e.data)};
   mr.onstop=()=>{
    const blob=new Blob(chunks.current,{type:mr.mimeType||"audio/webm"});
    setFiles([new File([blob],"field-voice-"+Date.now()+".webm",{type:blob.type})]);
    stream.getTracks().forEach(t=>t.stop());
   };
   recorder.current=mr;mr.start();setRecording(true);setType("voice_note");setMsg("");
   const SpeechRecognition=(window as any).SpeechRecognition||(window as any).webkitSpeechRecognition;
   if(SpeechRecognition){
    const recognition=new SpeechRecognition();
    recognition.continuous=true;recognition.interimResults=true;recognition.lang="en-US";
    recognition.onresult=(event:any)=>{
     let finalText="";
     for(let i=event.resultIndex;i<event.results.length;i++){
      if(event.results[i].isFinal)finalText+=event.results[i][0].transcript+" ";
     }
     if(finalText.trim())setNotes(prev=>(prev?prev+" ":"")+finalText.trim());
    };
    recognition.onerror=()=>{};
    recognition.start();speech.current=recognition;
   }
  }catch{setMsg("Microphone access was not available. You can still attach an audio file or type the note.");}
 }
 function stopRecording(){recorder.current?.stop();try{speech.current?.stop()}catch{}speech.current=null;setRecording(false)}

 async function currentLocation(){
  return await new Promise<{latitude:number;longitude:number;accuracy:number}|null>(resolve=>{
   if(!navigator.geolocation){resolve(null);return}
   navigator.geolocation.getCurrentPosition(
    pos=>resolve({latitude:pos.coords.latitude,longitude:pos.coords.longitude,accuracy:pos.coords.accuracy}),
    ()=>resolve(null),
    {enableHighAccuracy:true,timeout:5000,maximumAge:60000}
   );
  });
 }

 async function saveOne(s:ReturnType<typeof createClient>,userId:string,target:Project,file:File|null,location:{latitude:number;longitude:number;accuracy:number}|null,sites:Awaited<ReturnType<typeof jobSites>>,token:string|undefined){
  const details=file?await fileDetails(file):null;
  // Same file, nothing new said about it. A picked job is only compared with itself.
  const nearby=picked?[target.id]:jobs.filter(j=>j.organization_id===target.organization_id).map(j=>j.id);
  if(details&&!notes.trim()&&!title.trim()&&!amount.trim()&&!vendor.trim()&&await existingCopy(s,details.hash,nearby))return {copy:true,moved:false,found:0};
  const place=details?.location||location;
  let storagePath:string|null=null;
  if(file){
   const safe=file.name.replace(/[^a-zA-Z0-9._-]/g,"_");
   storagePath=target.id+"/"+crypto.randomUUID()+"-"+safe;
   const up=await s.storage.from("field-capture").upload(storagePath,file,{contentType:file.type||undefined});
   if(up.error)throw Error(up.error.message);
  }
  const money=amount?Number(amount.replace(/[^0-9.-]/g,"")):null;
  const evidenceType=type==="invoice"||type==="receipt"?"invoice":type==="progress"||type==="safety"||type==="delivery"?"photo":type==="incident"||type==="weather"||type==="delay"||type==="voice_note"?"field":"document";
  const ev=await s.from("evidence").insert({
   project_id:target.id,evidence_type:evidenceType,title:title.trim()||types.find(x=>x.key===type)?.label||"Field capture",
   source_system:"field_capture",storage_path:storagePath,occurred_at:details?.taken_at||new Date().toISOString(),raw_text:notes.trim()||null,
   metadata:{capture_type:type,original_file:file?.name||null,vendor_name:vendor.trim()||null,amount:money,location:place},created_by:userId
  }).select("id").single();
  if(ev.error)throw Error(ev.error.message);
  const r=await s.from("field_submissions").insert({
   project_id:target.id,submitted_by:userId,submission_type:type,title:title.trim()||null,notes:notes.trim()||null,transcript:type==="voice_note"?(notes.trim()||null):null,
   media_type:file?.type||null,storage_path:storagePath,amount:money,
   vendor_name:vendor.trim()||null,processing_status:"queued",evidence_id:ev.data.id,
   taken_at:details?.taken_at||null,latitude:place?.latitude??null,longitude:place?.longitude??null,content_hash:details?.hash||null,job_chosen:Boolean(picked),
   metadata:{file_name:file?.name||null,location:place}
  }).select("id").single();
  if(r.error)throw Error(r.error.message);
  // The capture is saved from here on: a problem below leaves it waiting, never "not saved".
  let job=target.id,found=-1;
  try{
   if(details)job=await fileCapture(s,{id:r.data.id,project_id:target.id},details,sites);
   if(token){
    const processed=await fetch("/api/field-process",{method:"POST",headers:{"Content-Type":"application/json",Authorization:"Bearer "+token},body:JSON.stringify({submissionId:r.data.id})});
    if(processed.ok)found=((await processed.json()) as {candidateCount?:number}).candidateCount||0;
   }
  }catch{/* counted as waiting */}
  return {copy:false,moved:job!==target.id,found};
 }

 async function submit(){
  const target=jobs.find(j=>j.id===picked)||project;
  if(!target||!canSubmit)return;
  if(!files.length&&!notes.trim()&&!title.trim()){setMsg("Add a photo, file, voice recording, or note first.");return}
  setBusy(true);setMsg("");const s=createClient();const auth=await s.auth.getUser();const user=auth.data.user;
  if(!user){window.location.href="/login";return}
  const location=shareLocation?await currentLocation():null;
  const token=(await s.auth.getSession()).data.session?.access_token;
  const sites=files.length&&!picked?await jobSites(s,jobs.filter(j=>j.organization_id===target.organization_id).map(j=>j.id)):[];
  let saved=0,copies=0,moved=0,found=0,waiting=0;const failed:File[]=[];let problem="";
  for(const f of files.length?files:[null]){
   if(files.length>1)setMsg("Saving "+(saved+copies+failed.length+1)+" of "+files.length+"…");
   try{const o=await saveOne(s,user.id,target,f,location,sites,token);if(o.copy)copies++;else{saved++;if(o.moved)moved++;if(o.found<0)waiting++;else found+=o.found}}
   catch(e){if(f)failed.push(f);problem=e instanceof Error?e.message:"Could not save."}
  }
  const parts=[saved?saved+(saved===1?" capture saved.":" captures saved."):"",moved?moved+" filed to another job by the photo's location. You can undo this in Changes.":"",
   copies?copies+(copies===1?" exact copy skipped.":" exact copies skipped."):"",found?found+" proposed facts to review.":"",waiting?"Automatic processing will run later for "+waiting+".":"",problem?(failed.length?failed.length+" not saved: ":"Not saved: ")+problem:""];
  setMsg(parts.filter(Boolean).join(" "));setFiles(failed);
  if(!problem){setTitle("");setNotes("");setAmount("");setVendor("");setShareLocation(false)}
  setBusy(false);await load();
 }

 if(!project||checkingAccess)return <main className="field-shell"><div className="field-loading">Loading field capture…</div></main>;
 if(!canSubmit)return <main className="field-shell"><header className="field-top"><BuildPathLogo/><a href={"/?project="+project.id}>Project ↗</a></header><section className="capture-card"><h2>Field reporting access required</h2><p>An administrator can enable “Submit reports from the field” for your project role. No capture was sent.</p></section></main>;
 const selected=types.find(x=>x.key===type)||types[0];
 return <main className="field-shell">
  <header className="field-top"><BuildPathLogo/><a href={"/?project="+project.id}>Project ↗</a></header>
  <section className="field-project"><div><small>FIELD CAPTURE</small><h1>{project.name}</h1><p>{[project.city,project.state].filter(Boolean).join(", ")||"Project site"}</p></div><span className="live-pill">● Connected</span></section>

  <section className="capture-card">
   <div className="capture-intro"><h2>What are you capturing?</h2><p>Get useful field intel into BuildPath in a few seconds.</p></div>
   <div className="capture-types">{types.map(t=><button key={t.key} className={type===t.key?"active":""} onClick={()=>{setType(t.key);setMsg("")}}><b>{t.icon}</b><span><strong>{t.label}</strong><small>{t.hint}</small></span></button>)}</div>

   <div className="capture-editor">
    <div className="capture-editor-head"><span className="capture-big-icon">{selected.icon}</span><div><h3>{selected.label}</h3><p>{selected.hint}</p></div></div>
    <input value={title} onChange={e=>setTitle(e.target.value)} placeholder="Short title (optional)"/>
    {(type==="receipt"||type==="invoice")&&<div className="capture-two"><input value={vendor} onChange={e=>setVendor(e.target.value)} placeholder="Vendor / merchant"/><input value={amount} onChange={e=>setAmount(e.target.value)} inputMode="decimal" placeholder="Amount"/></div>}
    <textarea value={notes} onChange={e=>setNotes(e.target.value)} placeholder={type==="incident"?"Describe what happened, who was involved, and any immediate action taken…":type==="weather"?"What weather conditions occurred? Was work delayed or stopped? For how long?":type==="delay"?"What work was impacted, why, and how many days (if known)?":"Add a quick note or description…"} />

    <label style={{display:"grid",gap:4,fontSize:12,color:"#6d7379",marginTop:10}}>Job<select value={picked} onChange={e=>setPicked(e.target.value)}><option value="">Let the photo decide (otherwise {project.name})</option>{jobs.map(j=><option key={j.id} value={j.id}>{j.name}</option>)}</select></label>
    <label style={{display:"flex",alignItems:"center",gap:8,fontSize:12,color:"#6d7379",marginTop:10}}><input type="checkbox" checked={shareLocation} onChange={e=>setShareLocation(e.target.checked)}/> Include optional location with this field report</label>
    <div className="capture-media">
     <label className="capture-upload"><input type="file" accept={type==="voice_note"?"audio/*":type==="receipt"||type==="invoice"||type==="progress"||type==="safety"||type==="delivery"?"image/*,application/pdf":"image/*,audio/*,application/pdf"} multiple={type!=="voice_note"} onChange={e=>setFiles(Array.from(e.target.files||[]))}/><b>＋</b><span>{files.length?(files.length===1?files[0].name:files.length+" files"):(type==="voice_note"?"Attach audio":"Take photo or choose file")}</span></label>
     <button className={recording?"record-button recording":"record-button"} onClick={recording?stopRecording:startRecording}>{recording?"■ Stop recording":"● Record voice note"}</button>
    </div>
    {files.length>0&&<div className="file-ready"><span>✓</span><p><strong>Ready to upload</strong><small>{files.length===1?files[0].name:files.length+" files"} · {Math.max(1,Math.round(files.reduce((n,f)=>n+f.size,0)/1024))} KB</small></p><button onClick={()=>setFiles([])}>×</button></div>}
    {msg&&<div className="form-message">{msg}</div>}
    <button className="field-submit" disabled={busy||recording} onClick={submit}>{busy?"Saving…":"Add to BuildPath →"}</button>
   </div>
  </section>

  <section className="recent-captures"><div className="field-section-title"><h2>Recent field intel</h2><small>Added to the same project evidence record</small></div>{captures.length?<div>{captures.map(c=><article key={c.id}><span>{types.find(x=>x.key===c.submission_type)?.icon||"＋"}</span><p><strong>{c.title||c.submission_type.replaceAll("_"," ")}</strong><small>{new Date(c.created_at).toLocaleString()} {c.vendor_name?"· "+c.vendor_name:""}</small></p><em className={"capture-status "+c.processing_status}>{c.processing_status.replaceAll("_"," ")}</em></article>)}</div>:<p className="field-empty">No field captures yet.</p>}</section>
 </main>
}
