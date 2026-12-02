// Browser side of plan upload: ask the server for a one-time link, send the file straight to storage with it, then
// ask the server to start reading the set. Runs as the signed-in person.
import type { SupabaseClient } from "@supabase/supabase-js";
import type { DirectUploadTicket } from "./adapters/directUpload";
import { DISCIPLINES, MAX_PLAN_BYTES, PLANS_BUCKET, formatFromFileName, type Discipline } from "./core/schema";

export const PLAN_ACCEPT = ".pdf,.dwg,.dxf,.rvt,.ifc";
export type UploadStage = "starting" | "uploading" | "reading";

/** Why this file cannot be uploaded, or null when it can. */
export function planFileProblem(file: { name: string; size: number }): string | null {
  if (!formatFromFileName(file.name)) return "Plans can be PDF, DWG, DXF, RVT or IFC files.";
  if (!file.size) return "That file is empty.";
  if (file.size > MAX_PLAN_BYTES) return "Plan files can be up to 200 MB.";
  return null;
}

async function call<T>(db: SupabaseClient, method: "POST" | "PUT", body: unknown): Promise<T> {
  const token = (await db.auth.getSession()).data.session?.access_token;
  if (!token) throw new Error("Your session expired. Sign in again.");
  const res = await fetch("/api/ingestion/upload", {
    method, headers: { "Content-Type": "application/json", Authorization: "Bearer " + token }, body: JSON.stringify(body),
  });
  const json = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(json.error || "Something went wrong. Try again.");
  return json;
}

/** Asks the server to read a set whose file is in storage (or to carry on with one that stopped). */
export const startReading = (db: SupabaseClient, setId: string) => call<{ setId: string; status: string }>(db, "PUT", { setId });

/** Sends the file to storage with the one-time link, reporting how much has gone (0 to 1). */
function send(ticket: DirectUploadTicket["upload"], file: File, bearer: string, onProgress: (fraction: number) => void): Promise<{ ok: boolean; detail: string }> {
  // The same request the Supabase client makes for a signed upload, sent by hand because fetch cannot report progress.
  const body = new FormData();
  body.append("cacheControl", "3600");
  // The type is the one the bucket accepts for this kind of file, whatever the computer calls it.
  body.append("", new File([file], file.name, { type: ticket.contentType }));
  return new Promise((done) => {
    const x = new XMLHttpRequest();
    x.open("PUT", ticket.signedUrl);
    x.setRequestHeader("apikey", process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY || "");
    x.setRequestHeader("Authorization", "Bearer " + bearer);
    x.setRequestHeader("x-upsert", "false");
    x.upload.onprogress = (e) => { if (e.lengthComputable && e.total) onProgress(Math.min(1, e.loaded / e.total)); };
    x.onload = () => done({ ok: x.status >= 200 && x.status < 300, detail: x.status + " " + x.responseText.slice(0, 300) });
    x.onerror = x.onabort = x.ontimeout = () => done({ ok: false, detail: "network" });
    x.send(body);
  });
}

/** Uploads one plan file to a job and starts reading it. Returns the new set's id. */
export async function uploadPlanFile(db: SupabaseClient, projectId: string, file: File, onStage: (s: UploadStage) => void, onProgress: (fraction: number) => void = () => {}): Promise<string> {
  const problem = planFileProblem(file);
  if (problem) throw new Error(problem);
  onStage("starting");
  const ticket = await call<DirectUploadTicket>(db, "POST", { projectId, fileName: file.name, fileSize: file.size });
  onStage("uploading");
  onProgress(0);
  const bearer = (await db.auth.getSession()).data.session?.access_token || "";
  const sent = await send(ticket.upload, file, bearer, onProgress);
  if (!sent.ok) {
    // Nothing arrived, so the set would only ever sit there waiting.
    await db.from("blueprint_sets").delete().eq("id", ticket.setId);
    throw new Error(/exceeded|too large|^413/i.test(sent.detail) ? "That file is larger than storage accepts." : "The upload did not finish. Try again.");
  }
  onStage("reading");
  await startReading(db, ticket.setId);
  return ticket.setId;
}

/** Removes a plan set: its files first, then the set and its sheets. Nothing is removed from the list if the files could not be. */
export async function removePlanSet(db: SupabaseClient, setId: string): Promise<void> {
  const set = await db.from("blueprint_sets").select("raw_file_path").eq("id", setId).maybeSingle();
  const sheets = await db.from("blueprint_sheets").select("raw_file_path,web_viewable_path").eq("set_id", setId).limit(5000);
  if (set.error || sheets.error || !set.data) throw new Error("Could not remove it. Try again.");
  const paths = [...new Set([set.data.raw_file_path, ...(sheets.data || []).flatMap((s) => [s.raw_file_path, s.web_viewable_path])].filter((p): p is string => Boolean(p)))];
  for (let i = 0; i < paths.length; i += 100) {
    const gone = await db.storage.from(PLANS_BUCKET).remove(paths.slice(i, i + 100));
    if (gone.error) throw new Error("Could not remove its files. Try again.");
  }
  const row = await db.from("blueprint_sets").delete().eq("id", setId).select("id");
  if (row.error || !row.data?.length) throw new Error("You can't remove plans on this job.");
}

export type SheetEdit = { sheetNumber: string; sheetTitle: string; discipline: Discipline; revision: string };
/** Tidies a person's correction to a sheet, or says what is wrong with it. */
export function checkSheetEdit(e: SheetEdit): { ok: true; value: SheetEdit } | { ok: false; problem: string } {
  const value = { sheetNumber: e.sheetNumber.trim().replace(/\s+/g, " "), sheetTitle: e.sheetTitle.trim().replace(/\s+/g, " "), discipline: e.discipline, revision: e.revision.trim() };
  if (!value.sheetNumber) return { ok: false, problem: "A sheet needs a number." };
  if (value.sheetNumber.length > 40 || value.sheetTitle.length > 200 || value.revision.length > 40) return { ok: false, problem: "That is too long." };
  if (!(DISCIPLINES as readonly string[]).includes(value.discipline)) return { ok: false, problem: "Choose a discipline." };
  return { ok: true, value };
}
/** Saves a person's correction to one sheet. */
export async function saveSheetEdit(db: SupabaseClient, sheetId: string, edit: SheetEdit): Promise<SheetEdit> {
  const checked = checkSheetEdit(edit);
  if (!checked.ok) throw new Error(checked.problem);
  const v = checked.value;
  const saved = await db.from("blueprint_sheets").update({ sheet_number: v.sheetNumber, sheet_title: v.sheetTitle, discipline: v.discipline, revision: v.revision })
    .eq("id", sheetId).select("id");
  if (saved.error || !saved.data?.length) throw new Error("Could not save that change.");
  return v;
}
