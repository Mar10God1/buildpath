// The pipeline's view of Supabase. It is given a client that acts as the signed-in person, so every read and write
// here passes the same job permissions (view_documents, upload_documents) as the rest of the app.
import type { SupabaseClient } from "@supabase/supabase-js";
import type { PipelineStore } from "./pipeline";
import { PLANS_BUCKET, setFromRow, sheetFromRow } from "./schema";

/** A worker that has not finished in this long is taken to have died (functions stop at 300 seconds). */
export const STALE_AFTER_MS = 6 * 60 * 1000;
const SHEET_PAGE = 1000, MAX_SHEETS = 20000;
const fail = (what: string, e: { message: string }) => new Error(`${what}: ${e.message}`);

export function supabaseStore(db: SupabaseClient): PipelineStore & {
  claimSet(setId: string, lease?: string): Promise<string | null>;
  fileExists(path: string): Promise<boolean>;
} {
  const files = () => db.storage.from(PLANS_BUCKET);
  return {
    async getSet(setId) {
      const { data, error } = await db.from("blueprint_sets").select("*").eq("id", setId).maybeSingle();
      if (error) throw fail("Could not load the plan set", error);
      return data ? setFromRow(data) : null;
    },
    /**
     * Takes the set for one worker. Succeeds when it is waiting or failed, when the last worker went quiet, or when
     * `lease` is the one the last run was given. Returns the new lease, or null when someone else has it.
     */
    async claimSet(setId, lease) {
      const mine = new Date().toISOString(), stale = new Date(Date.now() - STALE_AFTER_MS).toISOString();
      const who = [`status.in.(pending,failed)`, `and(status.eq.processing,processing_started_at.lt."${stale}")`];
      if (lease && /^[0-9TZ:.\-]+$/.test(lease)) who.push(`and(status.eq.processing,processing_started_at.eq."${lease}")`);
      const { data, error } = await db.from("blueprint_sets")
        .update({ status: "processing", processing_started_at: mine, error: null })
        .eq("id", setId).or(who.join(",")).select("id");
      if (error) throw fail("Could not start processing", error);
      return data?.length ? mine : null;
    },
    async patchSet(setId, patch) {
      const row: Record<string, unknown> = {};
      if (patch.status !== undefined) row.status = patch.status;
      if (patch.error !== undefined) row.error = patch.error;
      if (patch.syncedAt !== undefined) row.synced_at = patch.syncedAt;
      if (patch.metadata !== undefined) row.metadata = patch.metadata;
      const { error } = await db.from("blueprint_sets").update(row).eq("id", setId);
      if (error) throw fail("Could not update the plan set", error);
    },
    async fileExists(path) {
      const { data } = await files().exists(path);
      return Boolean(data);
    },
    async download(path) {
      const { data, error } = await files().download(path);
      if (error || !data) throw new Error("The uploaded file could not be found.");
      return new Uint8Array(await data.arrayBuffer());
    },
    async putFile(path, bytes, contentType) {
      const { error } = await files().upload(path, bytes, { contentType, upsert: true });
      if (error) throw fail("Could not store a sheet", error);
    },
    async signedUrl(path, seconds) {
      const { data, error } = await files().createSignedUrl(path, seconds);
      if (error || !data?.signedUrl) throw new Error("Could not open a sheet for reading.");
      return data.signedUrl;
    },
    async listSheets(setId) {
      // The API hands back at most 1,000 rows at a time, and a big set has more sheets than that.
      const rows: Record<string, unknown>[] = [];
      for (let from = 0; from < MAX_SHEETS; from += SHEET_PAGE) {
        const { data, error } = await db.from("blueprint_sheets").select("*").eq("set_id", setId)
          .order("page_number").order("id").range(from, from + SHEET_PAGE - 1);
        if (error) throw fail("Could not load sheets", error);
        rows.push(...(data || []));
        if ((data || []).length < SHEET_PAGE) break;
      }
      return rows.map(sheetFromRow);
    },
    async addSheet(d) {
      const { error } = await db.from("blueprint_sheets").upsert({
        set_id: d.setId, page_number: d.pageNumber, sheet_number: d.sheetNumber, file_format: d.fileFormat,
        raw_file_path: d.rawFileUrl, web_viewable_path: d.webViewableUrl, title_block_status: d.titleBlockStatus, metadata: d.metadata,
      }, { onConflict: "set_id,page_number", ignoreDuplicates: true });
      if (error) throw fail("Could not save a sheet", error);
    },
    async saveTitleBlock(sheet, status, block, note) {
      const row: Record<string, unknown> = {
        title_block_status: status,
        metadata: { ...sheet.metadata, titleBlock: { status, readAt: new Date().toISOString(), ...(note ? { note } : {}) } },
      };
      if (block) Object.assign(row, {
        sheet_number: block.sheetNumber, sheet_title: block.sheetTitle, discipline: block.discipline,
        revision: block.revision, revision_date: block.revisionDate,
      });
      const { error } = await db.from("blueprint_sheets").update(row).eq("id", sheet.id);
      if (error) throw fail("Could not save a title block", error);
    },
  };
}
