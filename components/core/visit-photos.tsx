"use client";

// A day's photos on a job, grouped by visit. Shows small copies; opening one gets the original.
import { useEffect, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import { photoMoments, type LatLng } from "@/lib/core/photo-moments";
import { validLocation } from "@/lib/core/photo-metadata";

type Row = { id: string; title: string | null; submission_type: string; storage_path: string; occurred_at: string; taken_at: string | null; latitude: number | null; longitude: number | null };
type Shot = Row & { project_id: string; location: LatLng | null };
const time = (t: string) => new Date(t).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });

function Thumb({ photo }: { photo: Row }) {
  const [src, setSrc] = useState("");
  useEffect(() => {
    let url = "", gone = false;
    void (async () => {
      const token = (await createClient().auth.getSession()).data.session?.access_token;
      if (!token) return;
      const r = await fetch(`/api/photo-copy?id=${photo.id}&size=thumb`, { headers: { Authorization: "Bearer " + token } });
      if (!r.ok || gone) return;
      url = URL.createObjectURL(await r.blob());
      if (gone) URL.revokeObjectURL(url); else setSrc(url);
    })();
    return () => { gone = true; if (url) URL.revokeObjectURL(url); };
  }, [photo.id]);
  async function open() {
    const tab = window.open("", "_blank");
    const r = await createClient().storage.from("field-capture").createSignedUrl(photo.storage_path, 300);
    if (tab && r.data?.signedUrl) { tab.opener = null; tab.location.href = r.data.signedUrl; } else tab?.close();
  }
  const name = photo.title || photo.submission_type.replace(/_/g, " ");
  return (
    <button onClick={() => void open()} title={"Open original: " + name} style={{ width: 96, height: 96, padding: 0, border: "1px solid #d9dde1", borderRadius: 8, overflow: "hidden", background: "#f2f4f6", cursor: "pointer" }}>
      {src ? <img src={src} alt={name} style={{ width: "100%", height: "100%", objectFit: "cover" }} /> : <small>{name}</small>}
    </button>
  );
}

export function VisitPhotos({ projectId, dayStart, dayEnd }: { projectId: string; dayStart: string; dayEnd: string }) {
  const [rows, setRows] = useState<Row[]>([]);
  useEffect(() => {
    let gone = false; setRows([]);
    void createClient().from("field_submissions").select("id,title,submission_type,storage_path,occurred_at,taken_at,latitude,longitude")
      .eq("project_id", projectId).like("media_type", "image/%").not("storage_path", "is", null)
      .gte("occurred_at", dayStart).lt("occurred_at", dayEnd).order("occurred_at").limit(200)
      .then((r) => { if (!gone) setRows((r.data || []) as Row[]); });
    return () => { gone = true; };
  }, [projectId, dayStart, dayEnd]);
  if (!rows.length) return null;
  const shots: Shot[] = rows.map((r) => ({ ...r, project_id: projectId, location: validLocation({ latitude: r.latitude, longitude: r.longitude }) }));
  const visits = photoMoments(shots);
  const loose = shots.filter((s) => !s.taken_at);
  const group = (key: string, label: string, photos: Row[]) => (
    <div key={key} style={{ marginTop: 12 }}><small>{label}</small><div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 6 }}>{photos.map((p) => <Thumb key={p.id} photo={p} />)}</div></div>
  );
  return (
    <div>
      {visits.map((v, i) => group(v.key, `Visit ${i + 1}: ${time(v.start)}${v.end !== v.start ? " to " + time(v.end) : ""} (${v.photos.length} photo${v.photos.length === 1 ? "" : "s"})`, v.photos))}
      {loose.length > 0 && group("loose", "No capture time in the photo", loose)}
    </div>
  );
}
