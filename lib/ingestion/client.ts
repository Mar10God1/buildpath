// Browser side of plan upload: ask the server for a one-time link, send the file straight to storage with it, then
// ask the server to start reading the set. Runs as the signed-in person.
import type { SupabaseClient } from "@supabase/supabase-js";
import type { DirectUploadTicket } from "./adapters/directUpload";
import { MAX_PLAN_BYTES, formatFromFileName } from "./core/schema";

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

/** Uploads one plan file to a job and starts reading it. Returns the new set's id. */
export async function uploadPlanFile(db: SupabaseClient, projectId: string, file: File, onStage: (s: UploadStage) => void): Promise<string> {
  const problem = planFileProblem(file);
  if (problem) throw new Error(problem);
  onStage("starting");
  const ticket = await call<DirectUploadTicket>(db, "POST", { projectId, fileName: file.name, fileSize: file.size });
  onStage("uploading");
  const { bucket, path, token, contentType } = ticket.upload;
  const sent = await db.storage.from(bucket).uploadToSignedUrl(path, token, file, { contentType });
  if (sent.error) {
    // Nothing arrived, so the set would only ever sit there waiting.
    await db.from("blueprint_sets").delete().eq("id", ticket.setId);
    throw new Error(/exceeded|too large|413/i.test(sent.error.message) ? "That file is larger than storage accepts." : "The upload did not finish. Try again.");
  }
  onStage("reading");
  await startReading(db, ticket.setId);
  return ticket.setId;
}
