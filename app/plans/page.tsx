"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import { AppSidebar } from "@/components/app-sidebar";
import { getProjectVisual } from "@/lib/project-visuals";
import { PLAN_ACCEPT, loadSheets, removePlanSet, saveSheetEdit, startReading, uploadPlanFile, type SheetEdit, type UploadStage } from "@/lib/ingestion/client";
import { DISCIPLINES, PLANS_BUCKET, inSetFolder, type Discipline } from "@/lib/ingestion/core/schema";

type Project = { id: string; name: string; project_type: string | null; hero_image_url: string | null };
type PlanSet = {
  id: string; name: string; status: "pending" | "processing" | "ready" | "failed"; file_name: string | null; file_format: string;
  file_size: number | null; error: string | null; created_at: string; processing_started_at: string | null; metadata: { pageCount?: number; sheetCount?: number };
};
type Sheet = {
  id: string; page_number: number | null; sheet_number: string; sheet_title: string; discipline: string; revision: string;
  revision_date: string | null; file_format: string; web_viewable_path: string | null; title_block_status: string;
};

const STAGE_TEXT: Record<UploadStage, string> = { starting: "Getting ready…", uploading: "Uploading…", reading: "Starting to read the sheets…" };
// A worker that has been quiet this long has stopped; the person can ask for it to carry on.
const QUIET_MS = 7 * 60 * 1000;
const size = (n: number | null) => (n == null ? "" : n >= 1048576 ? (n / 1048576).toFixed(1) + " MB" : Math.max(1, Math.round(n / 1024)) + " KB");
const working = (s: PlanSet) => s.status === "processing" || (s.status === "pending" && Date.now() - new Date(s.created_at).getTime() < QUIET_MS);
const stopped = (s: PlanSet) => s.status === "processing" && Date.now() - new Date(s.processing_started_at || s.created_at).getTime() > QUIET_MS;

function statusOf(s: PlanSet): { label: string; tone: string } {
  if (s.status === "ready") return { label: "Ready", tone: "approved" };
  if (s.status === "failed") return { label: "Needs attention", tone: "needs_attention" };
  if (stopped(s)) return { label: "Stopped", tone: "needs_attention" };
  if (s.status === "processing") return { label: "Reading", tone: "in_progress" };
  return working(s) ? { label: "Uploading", tone: "in_progress" } : { label: "Upload not finished", tone: "needs_attention" };
}

export default function PlansPage() {
  const [project, setProject] = useState<Project | null>(null);
  const [heroImage, setHeroImage] = useState("");
  const [canUpload, setCanUpload] = useState(false);
  const [sets, setSets] = useState<PlanSet[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [sheets, setSheets] = useState<Sheet[]>([]);
  const [discipline, setDiscipline] = useState("All");
  const [stage, setStage] = useState<UploadStage | null>(null);
  const [progress, setProgress] = useState(0);
  const [editing, setEditing] = useState<{ id: string; draft: SheetEdit } | null>(null);
  const [saving, setSaving] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [msg, setMsg] = useState("");
  const picked = useRef<string | null>(null);

  const loadSets = useCallback(async (projectId: string) => {
    const s = createClient();
    const r = await s.from("blueprint_sets").select("id,name,status,file_name,file_format,file_size,error,created_at,processing_started_at,metadata")
      .eq("project_id", projectId).order("created_at", { ascending: false }).limit(50);
    if (r.error) { setMsg("Plans could not be loaded."); return; }
    const list = (r.data || []) as PlanSet[];
    setSets(list);
    if (!picked.current || !list.some((x) => x.id === picked.current)) { picked.current = list[0]?.id ?? null; setSelected(picked.current); }
    if (!picked.current) { setSheets([]); return; }
    const sh = await loadSheets<Sheet>(s, picked.current, "id,page_number,sheet_number,sheet_title,discipline,revision,revision_date,file_format,web_viewable_path,title_block_status");
    if (sh) setSheets(sh);
  }, []);

  useEffect(() => {
    void (async () => {
      const s = createClient();
      const auth = await s.auth.getUser();
      if (!auth.data.user) { window.location.href = "/login?next=" + encodeURIComponent(window.location.pathname + window.location.search); return; }
      const wanted = new URLSearchParams(window.location.search).get("project");
      const pr = await s.from("projects").select("id,name,project_type,hero_image_url").order("created_at", { ascending: false });
      const list = (pr.data || []) as Project[], p = list.find((x) => x.id === wanted) || list[0];
      if (!p) { window.location.href = "/setup"; return; }
      setProject(p);
      const visual = getProjectVisual(p.project_type).image;
      if (p.hero_image_url) { const signed = await s.storage.from("project-assets").createSignedUrl(p.hero_image_url, 3600); setHeroImage(signed.data?.signedUrl || visual); } else setHeroImage(visual);
      const access = await s.rpc("project_permission_summary", { target_project: p.id });
      setCanUpload(Boolean((access.data as { upload_documents?: boolean } | null)?.upload_documents));
      await loadSets(p.id);
    })();
  }, [loadSets]);

  // While anything is still being read, look again every few seconds.
  const busy = sets.some(working);
  useEffect(() => {
    if (!project || !busy) return;
    const t = setInterval(() => void loadSets(project.id), 4000);
    return () => clearInterval(t);
  }, [project, busy, loadSets]);

  function choose(id: string) { picked.current = id; setSelected(id); setDiscipline("All"); setSheets([]); setEditing(null); if (project) void loadSets(project.id); }

  async function upload(file: File | undefined) {
    if (!file || !project || stage) return;
    setMsg(""); setProgress(0);
    try {
      const id = await uploadPlanFile(createClient(), project.id, file, setStage, setProgress);
      picked.current = id; setSelected(id); setDiscipline("All"); setSheets([]);
    } catch (e) { setMsg(e instanceof Error ? e.message : "The upload did not finish. Try again."); }
    setStage(null);
    await loadSets(project.id);
  }
  async function retry(set: PlanSet) {
    if (!project) return;
    setMsg("");
    try { await startReading(createClient(), set.id); }
    catch (e) { setMsg(e instanceof Error && /upload the file first/i.test(e.message) ? "That upload never finished. Remove it and upload the file again." : e instanceof Error ? e.message : "Could not start. Try again."); }
    await loadSets(project.id);
  }
  async function remove(set: PlanSet) {
    const n = set.id === selected ? sheets.length : set.metadata?.sheetCount || 0;
    if (!project || !window.confirm(`Remove "${set.name}"${n ? ` and its ${n} ${n === 1 ? "sheet" : "sheets"}` : ""}? This cannot be undone.`)) return;
    setMsg("");
    try { await removePlanSet(createClient(), set.id); setEditing(null); }
    catch (e) { setMsg(e instanceof Error ? e.message : "Could not remove it. Try again."); }
    await loadSets(project.id);
  }
  function edit(s: Sheet) {
    setMsg("");
    setEditing({ id: s.id, draft: { sheetNumber: s.sheet_number, sheetTitle: s.sheet_title, discipline: (DISCIPLINES as readonly string[]).includes(s.discipline) ? (s.discipline as Discipline) : "Other", revision: s.revision } });
  }
  async function save() {
    if (!editing || !project || saving) return;
    setSaving(true); setMsg("");
    try { await saveSheetEdit(createClient(), editing.id, editing.draft); setEditing(null); await loadSets(project.id); }
    catch (e) { setMsg(e instanceof Error ? e.message : "Could not save that change."); }
    setSaving(false);
  }
  async function open(sheet: Sheet) {
    if (!sheet.web_viewable_path || !project || !selected) return;
    if (!inSetFolder(sheet.web_viewable_path, project.id, selected)) { setMsg("That sheet could not be opened."); return; }
    // Opened before the link is ready, so the browser treats it as the person's own click.
    const tab = window.open("", "_blank");
    const signed = await createClient().storage.from(PLANS_BUCKET).createSignedUrl(sheet.web_viewable_path, 600);
    if (signed.data?.signedUrl && tab) tab.location.href = signed.data.signedUrl;
    else { tab?.close(); setMsg("That sheet could not be opened."); }
  }

  if (!project) return <main className="setup-shell"><section className="setup-card">Loading…</section></main>;
  const visual = getProjectVisual(project.project_type);
  const current = sets.find((x) => x.id === selected) || null;
  const counts = new Map<string, number>();
  for (const s of sheets) counts.set(s.discipline, (counts.get(s.discipline) || 0) + 1);
  // A filter with nothing left in it (its last sheet was just changed) falls back to everything.
  const filter = counts.has(discipline) ? discipline : "All";
  const shown = filter === "All" ? sheets : sheets.filter((s) => s.discipline === filter);
  const unread = sheets.filter((s) => s.title_block_status === "pending").length;
  const total = current?.metadata?.pageCount || sheets.length;

  return <div className="shell"><AppSidebar projectId={project.id} active="Plans" /><main className="main standalone-page">
    <header className="topbar compact-project-hero" style={{ backgroundImage: "linear-gradient(90deg,rgba(10,11,12,.88),rgba(10,11,12,.54) 55%,rgba(10,11,12,.35)),url(" + JSON.stringify(heroImage || visual.image) + ")" }}>
      <div><p className="eyebrow">{visual.eyebrow}</p><h1>Plans</h1><p>Upload a plan set for {project.name}. BuildPath splits it into sheets and reads each sheet&apos;s number, title and revision.</p></div>
      <a className="secondary-action" href={"/?project=" + project.id}>View Project →</a>
    </header>
    {msg && <div className="form-message" role="alert">{msg}</div>}

    <div className="plans-grid">
      <div className="plans-side">
        {canUpload && <section className="panel">
          <h3>Upload a plan set</h3>
          <label className={"upload-zone plans-drop" + (dragging ? " dragging" : "") + (stage ? " busy" : "")}
            onDragOver={(e) => { e.preventDefault(); setDragging(true); }} onDragLeave={() => setDragging(false)}
            onDrop={(e) => { e.preventDefault(); setDragging(false); void upload(e.dataTransfer.files?.[0]); }}>
            <input type="file" accept={PLAN_ACCEPT} disabled={Boolean(stage)} onChange={(e) => { const f = e.target.files?.[0]; e.target.value = ""; void upload(f); }} />
            <strong aria-live="polite">{stage === "uploading" ? `Uploading… ${Math.round(progress * 100)}%` : stage ? STAGE_TEXT[stage] : "Drop a plan file here"}</strong>
            {stage === "uploading" && <progress max={1} value={progress} aria-label="Upload progress" />}
            <small>{stage === "uploading" ? "Keep this page open until the upload finishes." : "or click to choose one"}</small>
            {!stage && <em>Choose file</em>}
            <p>PDF, DWG, DXF, RVT or IFC, up to 200 MB</p>
          </label>
        </section>}
        <section className="panel">
          <div className="panel-title"><h3>Plan sets</h3><span className="review-count">{sets.length}</span></div>
          {sets.length ? <div className="plans-sets">{sets.map((s) => { const st = statusOf(s); return <button key={s.id} className={s.id === selected ? "active" : ""} onClick={() => choose(s.id)} aria-pressed={s.id === selected}>
            <span className="file-badge">{s.file_format.toUpperCase()}</span>
            <span className="plans-set-name"><strong>{s.name}</strong><small>{new Date(s.created_at).toLocaleDateString()}{s.file_size ? " · " + size(s.file_size) : ""}{s.metadata?.sheetCount ? " · " + s.metadata.sheetCount + (s.metadata.sheetCount === 1 ? " sheet" : " sheets") : ""}</small></span>
            <span className={"status-pill " + st.tone}>{st.label}</span>
          </button>; })}</div>
            : <div className="empty-state"><p>{canUpload ? "No plans yet. Upload a set to get started." : "No plans have been added to this job yet."}</p></div>}
        </section>
      </div>

      <section className="panel plans-sheets">
        {!current ? <div className="empty-state"><p>Sheets appear here once a plan set is uploaded.</p></div> : <>
          <div className="panel-title"><div><h3>{current.name}</h3><p className="panel-copy">{current.file_name}</p></div><span className="plans-set-actions"><span className={"status-pill " + statusOf(current).tone}>{statusOf(current).label}</span>{canUpload && (current.status === "ready" || current.status === "failed") && <button onClick={() => void remove(current)}>Remove</button>}</span></div>
          {current.status === "failed" && <div className="plans-note bad"><span>{current.error || "This set could not be read."}</span>{canUpload && <button onClick={() => void retry(current)}>Try again</button>}</div>}
          {stopped(current) && <div className="plans-note bad"><span>Reading stopped part-way through.</span>{canUpload && <button onClick={() => void retry(current)}>Carry on</button>}</div>}
          {current.status === "pending" && !working(current) && <div className="plans-note bad"><span>This upload did not finish.</span>{canUpload && <><button onClick={() => void retry(current)}>Start reading</button><button onClick={() => void remove(current)}>Remove</button></>}</div>}
          {current.status === "processing" && !stopped(current) && <div className="plans-note"><span>{sheets.length < total || !sheets.length ? `Splitting into sheets… ${sheets.length}${total ? " of " + total : ""}` : `Reading title blocks… ${sheets.length - unread} of ${sheets.length}`}</span></div>}
          {sheets.length > 0 && <>
            {counts.size > 1 && <div className="plans-filters" role="group" aria-label="Filter by discipline">{["All", ...DISCIPLINES.filter((d) => counts.has(d))].map((d) =>
              <button key={d} className={d === filter ? "active" : ""} aria-pressed={d === filter} onClick={() => setDiscipline(d)}>{d} ({d === "All" ? sheets.length : counts.get(d)})</button>)}</div>}
            <div className="plans-table" role="table">
              <div className="plans-row plans-head" role="row"><span role="columnheader">Sheet</span><span role="columnheader">Title</span><span role="columnheader">Discipline</span><span role="columnheader">Revision</span><span /></div>
              {shown.map((s) => editing?.id === s.id ? <form className="plans-row editing" role="row" key={s.id} onSubmit={(e) => { e.preventDefault(); void save(); }}>
                <input role="cell" aria-label="Sheet number" value={editing.draft.sheetNumber} maxLength={40} autoFocus onChange={(e) => setEditing({ id: s.id, draft: { ...editing.draft, sheetNumber: e.target.value } })} />
                <input role="cell" aria-label="Sheet title" value={editing.draft.sheetTitle} maxLength={200} placeholder="Title" onChange={(e) => setEditing({ id: s.id, draft: { ...editing.draft, sheetTitle: e.target.value } })} />
                <select role="cell" aria-label="Discipline" value={editing.draft.discipline} onChange={(e) => setEditing({ id: s.id, draft: { ...editing.draft, discipline: e.target.value as Discipline } })}>{DISCIPLINES.map((d) => <option key={d}>{d}</option>)}</select>
                <input role="cell" aria-label="Revision" value={editing.draft.revision} maxLength={40} placeholder="Revision" onChange={(e) => setEditing({ id: s.id, draft: { ...editing.draft, revision: e.target.value } })} />
                <span role="cell" className="plans-row-actions"><button type="submit" disabled={saving}>{saving ? "Saving…" : "Save"}</button><button type="button" onClick={() => setEditing(null)} disabled={saving}>Cancel</button></span>
              </form> : <div className="plans-row" role="row" key={s.id}>
                <strong role="cell">{s.sheet_number}</strong>
                <span role="cell">{s.sheet_title || (s.title_block_status === "pending" ? "Reading…" : s.title_block_status === "unreadable" && /^Page \d+$/.test(s.sheet_number) ? "No title block found" : "")}</span>
                <span role="cell">{s.title_block_status === "read" || s.discipline !== "Other" ? s.discipline : ""}</span>
                <span role="cell">{[s.revision, s.revision_date].filter(Boolean).join(" · ")}</span>
                <span role="cell" className="plans-row-actions">{s.web_viewable_path ? <button onClick={() => void open(s)}>Open</button> : <small>No preview for {s.file_format.toUpperCase()} yet</small>}{canUpload && s.title_block_status !== "pending" && <button onClick={() => edit(s)} aria-label={"Edit " + s.sheet_number}>Edit</button>}</span>
              </div>)}
            </div>
          </>}
        </>}
      </section>
    </div>
  </main></div>;
}
