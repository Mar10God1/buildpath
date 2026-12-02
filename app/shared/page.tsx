"use client";
import { useEffect, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import { BuildPathLogo } from "@/components/buildpath-logo";

type Job = { guest_id: string; project_name: string; kind: string };
type View = { name: string; kind: string; progress?: number | null; schedule?: { name: string; start: string | null; finish: string | null; percent: number | null }[]; photos?: { path: string; taken: string | null }[]; selections?: { title: string | null; date: string | null }[]; contract?: number | null;
  change_orders: { id: string; number: number | null; title: string; description: string | null; amount: number | null; days: number | null; status: string }[]; documents: { id: string; title: string | null; path: string | null; bucket: string }[] };
const day = (v: string | null) => (v ? new Date(v.includes("T") ? v : v + "T12:00:00").toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric" }) : "Not set");
const money = (v: number | null | undefined) => (v == null ? "Not set" : Number(v).toLocaleString("en-US", { style: "currency", currency: "USD" }));

export default function SharedPage() {
  const [jobs, setJobs] = useState<Job[]>([]), [job, setJob] = useState(""), [view, setView] = useState<View | null>(null), [photos, setPhotos] = useState<string[]>([]), [msg, setMsg] = useState("Loading…");
  useEffect(() => { void (async () => {
    const s = createClient();
    if (!(await s.auth.getUser()).data.user) { window.location.href = "/login?next=" + encodeURIComponent(window.location.pathname + window.location.search); return; }
    const r = await s.rpc("my_guest_jobs"), list = (r.data || []) as Job[], want = new URLSearchParams(window.location.search).get("job");
    setJobs(list); setMsg(r.error ? "Could not load your jobs." : list.length ? "" : "No jobs are shared with you.");
    if (list.length) setJob(list.find((j) => j.guest_id === want)?.guest_id || list[0].guest_id);
  })(); }, []);
  useEffect(() => { if (!job) return; let on = true; setView(null); setPhotos([]); void (async () => {
    const s = createClient(), r = await s.rpc("guest_view", { p_guest: job });
    if (!on) return;
    if (r.error) return setMsg("This job is no longer shared with you.");
    const v = r.data as View; setView(v); setMsg("");
    const paths = (v.photos || []).map((p) => p.path);
    if (paths.length) { const u = await s.storage.from("field-capture").createSignedUrls(paths, 900); if (on) setPhotos((u.data || []).flatMap((x) => (x.signedUrl ? [x.signedUrl] : []))); }
  })(); return () => { on = false; }; }, [job]);
  async function open(bucket: string, path: string) {
    const r = await createClient().storage.from(bucket).createSignedUrl(path, 300);
    if (r.data?.signedUrl) window.open(r.data.signedUrl, "_blank", "noopener"); else setMsg("That file could not be opened.");
  }
  const panel = (title: string, body: React.ReactNode) => <section className="panel page-panel" style={{ marginBottom: 12 }}><h3>{title}</h3>{body}</section>;
  return (
    <main style={{ maxWidth: 900, margin: "0 auto", padding: 16 }}><BuildPathLogo />
      {jobs.length > 1 && <select aria-label="Job" value={job} onChange={(e) => setJob(e.target.value)}>{jobs.map((j) => <option key={j.guest_id} value={j.guest_id}>{j.project_name}</option>)}</select>}
      {msg && <p role="status">{msg}</p>}
      {view && <><h1>{view.name}</h1>
        {"progress" in view && panel(view.kind === "sub" ? "Your progress" : "Progress", <p>{view.progress == null ? "No progress yet." : view.progress + "% done"}</p>)}
        {view.schedule && panel(view.kind === "sub" ? "Your schedule" : "Schedule", view.schedule.length ? <ul>{view.schedule.map((a, i) => <li key={i}><strong>{a.name}</strong> · {day(a.start)} to {day(a.finish)}{a.percent != null && " · " + a.percent + "%"}</li>)}</ul> : <p>Nothing scheduled yet.</p>)}
        {view.contract !== undefined && panel("Contract amount", <p>{money(view.contract)}</p>)}
        {(view.change_orders.length > 0 || view.contract !== undefined) && panel("Change orders", view.change_orders.length ? <ul>{view.change_orders.map((c) => <li key={c.id}><strong>{c.number != null && "#" + c.number + " "}{c.title}</strong> · {money(c.amount)}{c.days ? " · " + c.days + " days" : ""} · {c.status}{c.description && <p>{c.description}</p>}</li>)}</ul> : <p>None yet.</p>)}
        {view.selections && panel("Selections", view.selections.length ? <ul>{view.selections.map((x, i) => <li key={i}>{x.title || "Selection"} · {day(x.date)}</li>)}</ul> : <p>None yet.</p>)}
        {view.documents.length > 0 && panel("Shared with you", <ul>{view.documents.map((d) => <li key={d.id}>{d.path ? <button className="text-button" onClick={() => open(d.bucket, d.path!)}>{d.title || "Document"}</button> : d.title}</li>)}</ul>)}
        {view.photos && panel("Progress photos", photos.length ? <div style={{ display: "grid", gap: 8, gridTemplateColumns: "repeat(auto-fill,minmax(160px,1fr))" }}>{photos.map((u) => <img key={u} src={u} alt="Job progress" loading="lazy" style={{ width: "100%", borderRadius: 6 }} />)}</div> : <p>None yet.</p>)}
      </>}
      <p className="panel-copy">This page is free. Run your own jobs? <a href="/setup">Start your own BuildPath account</a>.</p>
    </main>
  );
}
