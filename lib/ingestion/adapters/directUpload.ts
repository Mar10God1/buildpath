// Direct upload: a person drops a plan file into BuildPath. The file never passes through our server (Vercel stops
// request bodies at 4.5 MB and plan sets run to hundreds): the server records the set and hands back a one-time
// upload link, and the browser sends the file straight to storage with it.
import type { SupabaseClient } from "@supabase/supabase-js";
import type { BlueprintProviderAdapter } from "../core/adapter";
import { PLANS_BUCKET, contentTypeFor, formatFromFileName, rawSetPath, type UploadRequest } from "../core/schema";

export const directUploadAdapter: BlueprintProviderAdapter = {
  providerName: "upload",
  // Uploads have no outside account: there is nothing to sign in to, browse or pull.
  async validateCredentials() { return true; },
  async listAvailableProjects() { return []; },
  async fetchDrawingSets() { return []; },
  async downloadAssetStream() { throw new Error("Uploaded plans are read from storage, not from a provider."); },
};

export type DirectUploadTicket = {
  setId: string;
  upload: { bucket: string; path: string; token: string; signedUrl: string; contentType: string };
};
export class UploadRefused extends Error {
  status: number;
  constructor(message: string, status: number) { super(message); this.status = status; }
}

/**
 * Records a new plan set on the job and returns where to send its file. `db` acts as the signed-in person, so the
 * database refuses this for anyone who may not upload documents to the job.
 */
export async function beginDirectUpload(db: SupabaseClient, req: UploadRequest): Promise<DirectUploadTicket> {
  const format = formatFromFileName(req.fileName);
  if (!format) throw new UploadRefused("Plans can be PDF, DWG, DXF, RVT or IFC files.", 415);
  const setId = crypto.randomUUID(), path = rawSetPath(req.projectId, setId, format);
  const added = await db.from("blueprint_sets").insert({
    id: setId, project_id: req.projectId, source_provider: "upload",
    name: req.name || req.fileName.replace(/\.[a-z0-9]+$/i, ""), file_format: format,
    raw_file_path: path, file_name: req.fileName, file_size: req.fileSize,
  });
  if (added.error) {
    const denied = added.error.code === "42501" || added.error.code === "23503";
    throw new UploadRefused(denied ? "You can't upload plans to this job." : "Could not start the upload.", denied ? 403 : 500);
  }
  const signed = await db.storage.from(PLANS_BUCKET).createSignedUploadUrl(path);
  if (signed.error || !signed.data) {
    await db.from("blueprint_sets").delete().eq("id", setId);
    throw new UploadRefused("Could not start the upload.", 500);
  }
  return {
    setId,
    upload: { bucket: PLANS_BUCKET, path, token: signed.data.token, signedUrl: signed.data.signedUrl, contentType: contentTypeFor(format) },
  };
}
