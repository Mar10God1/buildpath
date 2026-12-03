"use client";

// "What changed on your jobs", the AI help switch, and the quiet once-a-day upkeep. Everything runs as the signed-in
// person, so the database decides what they see and what may change.
import { useEffect, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import { afterPageSettles, inOneTab, ranRecently } from "@/lib/core/background-job";
import { isDemoWindow } from "@/lib/core/demo";
import { autoMerge } from "@/lib/core/record-auto-merge";

type Change = { project_id: string; project_name: string; kind: string; added: number; changed: number; titles: string[] | null };
type Status = { enabled: boolean; unlimited: boolean; paused: boolean; today: Record<string, { limit: number; used: number }> };

const KINDS: Record<string, [string, string]> = {
  event: ["timeline item", "timeline items"], activity: ["schedule item", "schedule items"], change_order: ["change order", "change orders"],
  daily_log: ["daily log", "daily logs"], document: ["document", "documents"], person: ["person", "people"], company: ["company", "companies"],
};
const count = (n: number, kind: string) => n + " " + (KINDS[kind]?.[n === 1 ? 0 : 1] || kind);
const FEATURES: Record<string, string> = { text: "Writing", documents: "Documents", vision: "Photos" };

/** Yesterday morning through now, in this browser's time zone. */
function sinceYesterday() {
  const d = new Date();
  d.setDate(d.getDate() - 1);
  d.setHours(0, 0, 0, 0);
  return d.toISOString();
}

export function WhatChanged() {
  const [rows, setRows] = useState<Change[]>([]);
  useEffect(() => { createClient().rpc("what_changed", { p_since: sinceYesterday() }).then(({ data }) => setRows((data || []) as Change[])); }, []);
  if (!rows.length) return null;
  const jobs = [...new Set(rows.map((r) => r.project_id))];
  return <section className="panel page-panel">
    <div className="panel-title"><div><p className="eyebrow">SINCE YESTERDAY</p><h3>What changed on your jobs</h3></div></div>
    {jobs.map((id) => {
      const mine = rows.filter((r) => r.project_id === id);
      return <div key={id}><p><a href={"/?project=" + id}><strong>{mine[0].project_name}</strong></a></p>
        <ul>{mine.map((r) => <li key={r.kind}>
          {[r.added && count(r.added, r.kind) + " added", r.changed && count(r.changed, r.kind) + " changed"].filter(Boolean).join(", ")}
          {r.titles?.length ? ": " + r.titles.join(", ") : ""}
        </li>)}</ul></div>;
    })}
  </section>;
}

export function AiHelp() {
  const [status, setStatus] = useState<Status | null>(null);
  const [msg, setMsg] = useState("");
  useEffect(() => { createClient().rpc("ai_status").then(({ data }) => setStatus(data as Status | null)); }, []);
  if (!status) return null;
  async function change(on: boolean) {
    const s = createClient();
    const { data } = await s.auth.getUser();
    if (!data.user) return;
    const r = await s.from("user_settings").upsert({ user_id: data.user.id, ai_enabled: on, updated_at: new Date().toISOString() });
    if (r.error) { setMsg(r.error.message); return; }
    setStatus((x) => x && { ...x, enabled: on });
    setMsg(on ? "AI help is on." : "AI help is off. Nothing you do is sent to AI.");
  }
  return <section className="panel page-panel">
    <div className="panel-title"><div><p className="eyebrow">YOUR ACCOUNT</p><h3>AI help</h3></div></div>
    <label><input type="checkbox" checked={status.enabled} onChange={(e) => change(e.target.checked)} /> Let BuildPath use AI for what I add</label>
    {status.paused && <p className="panel-copy">AI help is paused for everyone until the 1st because the monthly budget is used up. Everything else keeps working.</p>}
    {status.enabled && <p className="panel-copy">Used today: {Object.entries(status.today).map(([k, v]) => (FEATURES[k] || k) + " " + v.used + (status.unlimited ? "" : " of " + v.limit)).join(" · ")}</p>}
    {msg && <div className="form-message">{msg}</div>}
  </section>;
}

/** Twice a day at most, after the page has loaded: merges sure duplicates. It never uses AI. */
export function useJobUpkeep(projectId: string | undefined, organizationId: string | null | undefined, refresh: () => void) {
  useEffect(() => {
    if (!projectId || isDemoWindow()) return;
    let gone = false;
    void afterPageSettles().then(() => inOneTab("upkeep", async () => {
      if (gone || ranRecently("upkeep:" + projectId, 12)) return;
      const s = createClient();
      const changed = await autoMerge(s, { organizationId, projectId });
      if (changed && !gone) refresh();
    })).catch(() => undefined);
    return () => { gone = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, organizationId]);
}

/** Documents whose reading was cut off. Reading them uses this person's AI allowance, so they are named and nothing runs
 *  until the person presses the button: the uploader saved on a document can be changed by others on the job. */
export function UnfinishedDocuments({ projectId, refresh }: { projectId: string; refresh: () => void }) {
  const [jobs, setJobs] = useState<{ id: string; file_name: string }[]>([]);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  useEffect(() => {
    let gone = false;
    void (async () => {
      const s = createClient();
      const { data: { user } } = await s.auth.getUser();
      if (!user) return;
      const { data } = await s.from("ingestion_jobs").select("id,file_name").eq("project_id", projectId).eq("status", "queued").eq("created_by", user.id).like("storage_path", projectId + "/%").order("created_at").limit(3);
      if (!gone) setJobs(data || []);
    })();
    return () => { gone = true; };
  }, [projectId]);
  async function finish() {
    setBusy(true); setMsg("");
    const token = (await createClient().auth.getSession()).data.session?.access_token;
    const left: typeof jobs = [];
    let done = 0;
    for (const job of jobs) {
      const r = token ? await fetch("/api/extract", { method: "POST", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token }, body: JSON.stringify({ jobId: job.id }) }).catch(() => null) : null;
      if (r?.ok) done++; else left.push(job);
    }
    setJobs(left); setBusy(false);
    if (left.length) setMsg("Could not finish " + left.map((j) => j.file_name).join(", ") + ".");
    if (done) refresh();
  }
  if (!jobs.length && !msg) return null;
  return <section className="panel page-panel">
    <div className="panel-title"><div><p className="eyebrow">NOT FINISHED</p><h3>Documents still to be read</h3></div></div>
    <p className="panel-copy">Reading these counts toward your AI use. Only finish files you recognize.</p>
    <ul>{jobs.map((j) => <li key={j.id}>{j.file_name}</li>)}</ul>
    {jobs.length > 0 && <button disabled={busy} onClick={finish}>{busy ? "Reading…" : "Finish reading"}</button>}
    {msg && <div className="form-message">{msg}</div>}
  </section>;
}
