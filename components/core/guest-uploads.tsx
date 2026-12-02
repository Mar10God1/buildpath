"use client";
import { useCallback, useEffect, useState } from "react";
import { createClient } from "@/lib/supabase/client";
type Row = { id: string; name: string; note: string | null; photos: string[]; created_at: string };
type Removed = { id: string; name: string; note: string | null };
/** What guests sent from upload links, in Changes. Removing hides it at once and can be taken back. */
export function GuestUploads({ projectId, canRemove }: { projectId: string; canRemove: boolean }) {
  const [rows, setRows] = useState<Row[]>([]), [gone, setGone] = useState<Removed[]>([]), [urls, setUrls] = useState<Record<string, string>>({}), [msg, setMsg] = useState("");
  const load = useCallback(async () => {
    const s = createClient();
    const [u, r] = await Promise.all([s.from("guest_uploads").select("id,name,note,photos,created_at").eq("project_id", projectId).order("created_at", { ascending: false }).limit(50), canRemove ? s.rpc("removed_guest_uploads", { p_project: projectId }) : Promise.resolve({ data: [] })]);
    const list = (u.data || []) as Row[], paths = list.flatMap((x) => x.photos);
    setRows(list); setGone((r.data || []) as Removed[]);
    if (paths.length) { const f = await s.storage.from("guest-uploads").createSignedUrls(paths, 900); setUrls(Object.fromEntries((f.data || []).flatMap((x) => (x.path && x.signedUrl ? [[x.path, x.signedUrl]] : [])))); }
  }, [projectId, canRemove]);
  useEffect(() => { void load(); }, [load]);
  async function set(id: string, removed: boolean) {
    const r = await createClient().rpc("set_guest_upload_removed", { p_upload: id, p_removed: removed });
    setMsg(r.error ? r.error.message : ""); await load();
  }
  if (!rows.length && !gone.length) return null;
  return <section className="panel"><div className="panel-title"><div><p className="eyebrow">FROM UPLOAD LINKS</p><h3>Sent by guests</h3></div></div>{msg && <p role="status" className="form-message">{msg}</p>}
    <ul className="change-list">{rows.map((r) => <li key={r.id}><span><strong>{r.name}</strong><small>{new Date(r.created_at).toLocaleString("en-US")}</small>{r.note && <p>{r.note}</p>}{r.photos.filter((p) => urls[p]).map((p) => <a key={p} href={urls[p]} target="_blank" rel="noopener noreferrer"><img src={urls[p]} alt={"Photo from " + r.name} loading="lazy" style={{ width: 96, height: 96, objectFit: "cover", borderRadius: 6, marginRight: 6 }} /></a>)}</span>{canRemove && <span className="change-actions"><button type="button" className="secondary-action" onClick={() => void set(r.id, true)}>Remove</button></span>}</li>)}
      {gone.map((r) => <li key={r.id} className="undone"><span><strong>{r.name}</strong><small>Removed{r.note ? " · " + r.note.slice(0, 80) : ""}</small></span><span className="change-actions"><button type="button" className="secondary-action" onClick={() => void set(r.id, false)}>Put back</button></span></li>)}</ul></section>;
}
