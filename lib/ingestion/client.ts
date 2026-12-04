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

/** Every file under one folder of the plans bucket (not its sub-folders), a page at a time. */
async function filesIn(db: SupabaseClient, folder: string): Promise<string[]> {
  const listed = await db.storage.from(PLANS_BUCKET).list(folder, { limit: 1000 });
  if (listed.error) throw new Error("Could not remove its files. Try again.");
  return (listed.data || []).filter((f) => f.id).map((f) => folder + "/" + f.name);
}

/**
 * Removes a plan set: its files first, then the set and its sheets. The files are found by looking in the set's own
 * folder, <job>/<set>/, never from the paths written on its rows, so nothing outside that folder can be touched.
 * Nothing is removed from the list if the files could not be.
 */
export async function removePlanSet(db: SupabaseClient, setId: string): Promise<void> {
  const set = await db.from("blueprint_sets").select("id,project_id").eq("id", setId).maybeSingle();
  if (set.error || !set.data) throw new Error("Could not remove it. Try again.");
  const root = `${set.data.project_id}/${set.data.id}`;
  for (const folder of [root + "/sheets", root]) {
    // Each pass removes what it listed, so the next listing is the next page. A pass that removes nothing stops it.
    for (let pass = 0; pass < 100; pass++) {
      const paths = await filesIn(db, folder);
      if (!paths.length) break;
      const gone = await db.storage.from(PLANS_BUCKET).remove(paths);
      if (gone.error || !gone.data?.length) throw new Error("Could not remove its files. Try again.");
    }
  }
  const row = await db.from("blueprint_sets").delete().eq("id", setId).select("id");
  if (row.error || !row.data?.length) throw new Error("You can't remove plans on this job.");
}

/** All of a set's sheets, in page order. The API returns at most 1,000 rows at a time, so this asks until it has them all. */
export async function loadSheets<T>(db: SupabaseClient, setId: string, columns: string): Promise<T[] | null> {
  const rows: T[] = [];
  for (let from = 0; from < 20000; from += 1000) {
    const page = await db.from("blueprint_sheets").select(columns).eq("set_id", setId).order("page_number").order("id").range(from, from + 999);
    if (page.error) return null;
    rows.push(...((page.data || []) as T[]));
    if ((page.data || []).length < 1000) break;
  }
  return rows;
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
