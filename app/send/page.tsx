"use client";
import { FormEvent, useEffect, useRef, useState } from "react";
import { BuildPathLogo } from "@/components/buildpath-logo";
import { UPLOAD_LIMITS } from "@/lib/core/guest-sharing";

/** Shrinks a phone photo so five of them fit in one send. */
async function shrink(file: File): Promise<File> {
  try {
    const img = await createImageBitmap(file), k = Math.min(1, 1600 / Math.max(img.width, img.height)), c = document.createElement("canvas");
    c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
    c.getContext("2d")!.drawImage(img, 0, 0, c.width, c.height);
    const blob = await new Promise<Blob | null>((r) => c.toBlob(r, "image/jpeg", 0.75));
    return blob ? new File([blob], "photo.jpg", { type: "image/jpeg" }) : file;
  } catch { return file; }
}
export default function SendPage() {
  const token = useRef(""), submission = useRef("");
  const [page, setPage] = useState<{ label: string; job: string; open: boolean } | null>(null);
  const [msg, setMsg] = useState("Checking this link…"), [busy, setBusy] = useState(false), [files, setFiles] = useState<File[]>([]), [name, setName] = useState(""), [note, setNote] = useState("");
  useEffect(() => {
    token.current = window.location.hash.slice(1); submission.current = crypto.randomUUID();
    fetch("/api/guest-upload", { headers: { "x-upload-token": token.current }, cache: "no-store" }).then(async (r) => {
      const b = await r.json();
      if (!r.ok) return setMsg(b.error || "This link is not available.");
      setPage(b); setMsg(b.open ? "" : "This upload link is closed.");
    }).catch(() => setMsg("This page could not load. Please try again."));
  }, []);
  // Any change is a new send; sending the same thing again after a failure is not.
  const changed = () => { submission.current = crypto.randomUUID(); setMsg(""); };
  async function send(e: FormEvent) {
    e.preventDefault(); setBusy(true); setMsg("");
    try {
      const f = new FormData();
      f.set("submission_id", submission.current); f.set("name", name); f.set("note", note);
      for (const p of files) f.append("photos", p);
      const r = await fetch("/api/guest-upload", { method: "POST", headers: { "x-upload-token": token.current }, body: f }), b = await r.json().catch(() => ({}));
      if (r.ok) { setFiles([]); setNote(""); submission.current = crypto.randomUUID(); (e.target as HTMLFormElement).reset(); setMsg("Sent. Thank you!"); } else setMsg(b.error || "That could not be sent. Please try again.");
    } catch { setMsg("That could not be sent. Please try again."); }
    setBusy(false);
  }
  return (
    <main className="field-join-shell"><section className="field-join-card"><BuildPathLogo /><p className="eyebrow">SEND PHOTOS</p>
      <h1>{page ? page.job : "Send photos to the job"}</h1>{page && <p>{page.label}</p>}
      {page?.open && <form onSubmit={send} style={{ display: "grid", gap: 10 }}>
        <label>First name<input required maxLength={UPLOAD_LIMITS.name} value={name} onChange={(e) => { setName(e.target.value); changed(); }} /></label>
        <label>Photos (up to {UPLOAD_LIMITS.photos})<input type="file" accept="image/jpeg,image/png,image/webp" multiple onChange={async (e) => { const list = Array.from(e.target.files || []).slice(0, UPLOAD_LIMITS.photos); changed(); setFiles(await Promise.all(list.map(shrink))); }} /></label>
        <label>Note<textarea maxLength={UPLOAD_LIMITS.note} value={note} onChange={(e) => { setNote(e.target.value); changed(); }} /></label>
        <button className="primary-action" disabled={busy || !name.trim() || (!files.length && !note.trim())}>{busy ? "Sending…" : "Send"}</button>
      </form>}
      {msg && <p role="status">{msg}</p>}
    </section></main>
  );
}
