// Adapted from LifePath lib/event-guestbook-server.ts @ f664ba8. Server only. A link lets its holder add, never read.
import { createHash } from "node:crypto";
import sharp from "sharp";
import type { SupabaseClient } from "@supabase/supabase-js";
import { UPLOAD_LIMITS as L } from "./guest-sharing";

export class UploadError extends Error { status: number; constructor(m: string, status = 400) { super(m); this.status = status; } }
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const tokenHash = (t: string | null) => (t && /^[A-Za-z0-9_-]{32}$/.test(t) ? createHash("sha256").update(t).digest("hex") : null);
const TOO_BIG = "Choose fewer or smaller photos. Each send can be up to 4 MB.";

/** Counts the bytes as they arrive: Content-Length can be missing or wrong. */
export async function boundedForm(req: Request): Promise<FormData> {
  const type = req.headers.get("content-type") || "", reader = req.body?.getReader();
  if (!type.toLowerCase().startsWith("multipart/form-data;") || !reader) throw new UploadError("Please send this from the upload page.");
  if (Number(req.headers.get("content-length")) > L.requestBytes) throw new UploadError(TOO_BIG, 413);
  const chunks: Uint8Array[] = []; let n = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    if ((n += value.byteLength) > L.requestBytes) { await reader.cancel(); throw new UploadError(TOO_BIG, 413); }
    chunks.push(value);
  }
  try { return await new Response(Buffer.concat(chunks), { headers: { "content-type": type } }).formData(); }
  catch { throw new UploadError("Those photos could not be read. Please choose them again."); }
}

export function imageType(b: Uint8Array): string | null {
  const s = (i: number, n: number) => String.fromCharCode(...b.slice(i, i + n));
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b[0] === 0x89 && s(1, 3) === "PNG") return "image/png";
  if (s(0, 4) === "RIFF" && s(8, 4) === "WEBP") return "image/webp";
  return null;
}

export async function prepareUpload(form: FormData) {
  for (const k of form.keys()) if (!["submission_id", "name", "note", "photos"].includes(k)) throw new UploadError("Please send this from the upload page.");
  const text = (k: string) => { const v = form.getAll(k); if (v.length > 1 || (v.length && typeof v[0] !== "string")) throw new UploadError("Please check your name and note."); return String(v[0] || "").trim(); };
  const submission = text("submission_id"), name = text("name"), note = text("note") || null, files = form.getAll("photos");
  if (!uuid.test(submission)) throw new UploadError("Please reload the page and try again.");
  if (!name || name.length > L.name) throw new UploadError("Enter your first name.");
  if ((note?.length || 0) > L.note) throw new UploadError("Keep the note under 2,000 characters.");
  if (files.length > L.photos) throw new UploadError("Add up to 5 photos at a time.");
  if (!note && !files.length) throw new UploadError("Add a photo or a note first.");
  const hash = createHash("sha256").update(JSON.stringify({ name, note })), photos: Buffer[] = [];
  for (const f of files) {
    if (typeof f === "string" || !f.size || f.size > L.photoBytes) throw new UploadError("Choose JPG, PNG or WebP photos under 3 MB each.");
    const bytes = Buffer.from(await f.arrayBuffer());
    if (!imageType(bytes) || imageType(bytes) !== f.type) throw new UploadError("Choose JPG, PNG or WebP photos under 3 MB each.");
    photos.push(bytes); hash.update(createHash("sha256").update(bytes).digest());
  }
  return { submission, name, note, photos, hash: hash.digest("hex"), bytes: photos.length ? L.requestBytes : 0 };
}

export function uploadFailure(e: unknown): UploadError {
  if (e instanceof UploadError) return e;
  const m = e && typeof e === "object" && "message" in e ? String(e.message) : "";
  if (m.includes("guest_upload_closed")) return new UploadError("This upload link is closed.", 410);
  if (m.includes("guest_upload_removed")) return new UploadError("This was removed by the builder.", 410);
  if (m.includes("guest_upload_busy")) return new UploadError("Still sending. Try again in a moment.", 409);
  if (m.includes("guest_upload_rate_limit")) return new UploadError("Too many sends right now. Try again in a few minutes.", 429);
  if (m.includes("guest_upload_capacity_limit")) return new UploadError("This link is full. Please tell the builder.", 429);
  if (m.includes("guest_upload_invalid")) return new UploadError("That could not be added. Please check your name, note and photos.");
  return new UploadError("That could not be saved. Your note and photos are still here; please try again.", 503);
}

export async function saveUpload(db: SupabaseClient, hash: string, p: Awaited<ReturnType<typeof prepareUpload>>) {
  const { data, error } = await db.rpc("guest_upload_reserve", { p_token_hash: hash, p_submission: p.submission, p_payload_hash: p.hash, p_name: p.name, p_note: p.note, p_bytes: p.bytes });
  if (error) throw error;
  if (data.status === "published") return;
  const paths = p.photos.map((_, i) => data.prefix + i + ".jpg"), done: string[] = [];
  try {
    let total = 0;
    for (let i = 0; i < paths.length; i++) {
      let jpg: Buffer;
      // Decoded and saved again, which also drops location and camera details.
      try { jpg = await sharp(p.photos[i], { limitInputPixels: 24_000_000, failOn: "warning", animated: false }).rotate().resize(1800, 1800, { fit: "inside", withoutEnlargement: true }).jpeg({ quality: 85 }).toBuffer(); }
      catch { throw new UploadError("One of these photos could not be opened. Please choose another."); }
      if (jpg.length > L.photoBytes || (total += jpg.length) > L.requestBytes) throw new UploadError(TOO_BIG, 413);
      done.push(paths[i]);
      const up = await db.storage.from("guest-uploads").upload(paths[i], jpg, { contentType: "image/jpeg", upsert: false });
      if (up.error) throw up.error;
    }
    const pub = await db.rpc("guest_upload_publish", { p_upload: data.id, p_attempt: data.attempt, p_photos: paths });
    if (pub.error) throw pub.error;
  } catch (e) {
    // A lost reply can follow a publish that worked: only clean up when the database says it is still unsaved (busy). A closed link says nothing either way.
    const again = await db.rpc("guest_upload_reserve", { p_token_hash: hash, p_submission: p.submission, p_payload_hash: p.hash, p_name: p.name, p_note: p.note, p_bytes: 0 });
    if (again.data?.status === "published") return;
    if (again.error && again.error.message.includes("guest_upload_busy")) {
      if (done.length) await db.storage.from("guest-uploads").remove(done).catch(() => undefined);
      await db.rpc("guest_upload_release", { p_upload: data.id, p_attempt: data.attempt });
    }
    throw e;
  }
}
