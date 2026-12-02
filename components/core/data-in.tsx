"use client";

// Export to a spreadsheet, bring it (or a Buildertrend or JobTread export) back, see every change first, and undo.
import { useCallback, useEffect, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import type { SheetPlan } from "@/lib/core/spreadsheet-roundtrip";

type Past = { id: string; file_name: string | null; source: string; created_at: string; undone_at: string | null; changes: unknown[] };
const FROM: Record<string, string> = { spreadsheet: "A BuildPath spreadsheet", buildertrend: "A Buildertrend export", jobtread: "A JobTread export" };

export function DataIn({ projectId, organizationId, refresh }: { projectId?: string; organizationId?: string; refresh: () => void }) {
  const [source, setSource] = useState("spreadsheet");
  const [file, setFile] = useState<File | null>(null);
  const [plans, setPlans] = useState<SheetPlan[] | null>(null);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [past, setPast] = useState<Past[]>([]);
  const [busy, setBusy] = useState("");
  const [msg, setMsg] = useState("");

  const loadPast = useCallback(async () => {
    const q = createClient().from("spreadsheet_imports").select("id,file_name,source,created_at,undone_at,changes");
    const { data } = await (projectId ? q.eq("project_id", projectId) : q.eq("organization_id", organizationId!)).order("created_at", { ascending: false }).limit(10);
    setPast((data || []) as Past[]);
  }, [projectId, organizationId]);
  useEffect(() => { void loadPast(); }, [loadPast]);

  async function send(action: string, extra: Record<string, string | File> = {}) {
    const token = (await createClient().auth.getSession()).data.session?.access_token;
    const body = new FormData();
    for (const [k, v] of Object.entries({ action, source, ...(projectId ? { projectId } : { organizationId: organizationId! }), ...extra })) body.set(k, v);
    const r = await fetch("/api/data-in", { method: "POST", headers: { Authorization: "Bearer " + token }, body });
    if (!r.ok) throw new Error((await r.json().catch(() => null))?.error || "That did not work.");
    return r;
  }
  async function run(label: string, fn: () => Promise<void>) {
    setBusy(label); setMsg("");
    try { await fn(); } catch (e) { setMsg(e instanceof Error ? e.message : "That did not work."); }
    setBusy("");
  }
  const clear = () => { setPlans(null); setWarnings([]); setPicked(new Set()); };
  const download = () => run("export", async () => {
    const r = await send("export"), url = URL.createObjectURL(await r.blob()), a = document.createElement("a");
    a.href = url; a.download = /filename="([^"]+)"/.exec(r.headers.get("content-disposition") || "")?.[1] || "BuildPath.xlsx";
    a.click(); setTimeout(() => URL.revokeObjectURL(url), 10000);
  });
  const preview = () => run("preview", async () => {
    clear();
    const d = await (await send("preview", { file: file! })).json() as { plans: SheetPlan[]; warnings: string[] };
    setPlans(d.plans); setWarnings(d.warnings);
    setPicked(new Set(d.plans.flatMap((p) => p.rows.flatMap((r) => r.status === "new" && r.selected ? [r.key] : r.changes.filter((c) => c.selected).map((c) => c.key)))));
  });
  const apply = () => run("apply", async () => {
    const d = await (await send("apply", { file: file!, keys: JSON.stringify([...picked]) })).json() as { changed: number; skipped: number };
    clear(); setFile(null);
    setMsg(`${d.changed} ${d.changed === 1 ? "record" : "records"} saved.` + (d.skipped ? ` ${d.skipped} skipped because something changed since the preview.` : "") + (d.changed ? " You can undo this below." : ""));
    await loadPast(); refresh();
  });
  const undo = (id: string) => run(id, async () => {
    const { data, error } = await createClient().rpc("undo_spreadsheet_import", { p_import: id });
    if (error) throw new Error(error.message);
    setMsg(`${data.undone} undone.` + (data.kept ? ` ${data.kept} kept because they were changed, locked or used since.` : ""));
    await loadPast(); refresh();
  });
  const toggle = (k: string) => setPicked((p) => { const n = new Set(p); if (!n.delete(k)) n.add(k); return n; });
  const shown = (plans || []).map((p) => ({ ...p, rows: p.rows.filter((r) => r.status !== "unchanged" || r.notes.length) }));

  return <section className="panel page-panel">
    <div className="panel-title"><div><p className="eyebrow">DATA IN AND OUT</p><h3>{projectId ? "This job in a spreadsheet" : "Companies, people and vendors in a spreadsheet"}</h3></div>
      <button className="primary-action" disabled={!!busy} onClick={download}>{busy === "export" ? "Making it…" : "Download spreadsheet"}</button></div>
    <p className="panel-copy">Fill in the blanks and bring it back. You see every change before it is saved. Nothing is ever deleted, and you can undo an import.</p>
    <div className="inline-form">
      <select aria-label="What you are bringing in" value={source} onChange={(e) => { setSource(e.target.value); clear(); }}>{Object.entries(FROM).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
      <input aria-label="File" type="file" accept={source === "spreadsheet" ? ".xlsx" : ".xlsx,.csv"} onChange={(e) => { setFile(e.target.files?.[0] || null); clear(); }} />
      <button disabled={!file || !!busy} onClick={preview}>{busy === "preview" ? "Reading…" : "See changes"}</button>
    </div>
    {msg && <div className="form-message" role="status">{msg}</div>}
    {warnings.map((w) => <p key={w} className="panel-copy">{w}</p>)}
    {plans && <>
      {shown.every((p) => !p.rows.length) && <p>Nothing to change. It all matches what is saved.</p>}
      {shown.filter((p) => p.rows.length).map((p) => <div key={p.key}><h4>{p.label}</h4>
        <ul>{p.rows.map((r) => <li key={r.key}>
          {r.status === "new" ? <label><input type="checkbox" checked={picked.has(r.key)} onChange={() => toggle(r.key)} /> <strong>Add {r.title}</strong></label> : <strong>{r.title} <small>row {r.rowNumber}</small></strong>}
          {r.status !== "error" && r.changes.map((c) => <div key={c.key}><label><input type="checkbox" checked={picked.has(c.key)} onChange={() => toggle(c.key)} /> {c.label}: {c.kind === "fill" ? <>fill in “{c.to}”</> : <>“{c.from}” becomes “{c.to}”{c.confirmed && <em> (replaces a confirmed value)</em>}</>}</label></div>)}
          {[...r.errors, ...r.notes].map((t) => <div key={t}><small>{t}</small></div>)}
        </li>)}</ul></div>)}
      {picked.size > 0 && <button className="primary-action" disabled={!!busy} onClick={apply}>{busy === "apply" ? "Saving…" : `Save ${picked.size} ticked`}</button>} <button disabled={!!busy} onClick={clear}>Cancel</button>
    </>}
    {past.length > 0 && <><h4>Your imports</h4><ul>{past.map((i) => <li key={i.id}>{i.file_name || FROM[i.source]} · {new Date(i.created_at).toLocaleString()} · {i.changes.length} {i.changes.length === 1 ? "record" : "records"} {i.undone_at ? <em>undone</em> : <button disabled={!!busy} onClick={() => undo(i.id)}>{busy === i.id ? "Undoing…" : "Undo"}</button>}</li>)}</ul></>}
  </section>;
}
