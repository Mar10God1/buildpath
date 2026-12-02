// Turns a stored plan file into sheets: split -> store each sheet -> read its title block -> mark the set ready.
// It runs in the background, never inside the request that received the file, and it can stop when its time is up
// and carry on in a later run: every step looks at what is already saved and only does what is missing, so running
// it twice never makes a second copy of a sheet.
// Sources that are pulled (Drive, Procore and so on) will first fetch the file and store it at the set's raw path;
// from there they go through this same function.
import { openPdf, splitPages } from "../processors/pdfSplitter";
import { translateCad } from "../processors/cadTranslator";
import type { TitleBlockReader } from "../processors/titleBlockOcr";
import type { BlueprintSet, BlueprintSheet, FileFormat, SetStatus, TitleBlock, TitleBlockStatus } from "./schema";
import { inSetFolder, rawSetPath, sheetPath } from "./schema";

export type SheetDraft = {
  setId: string;
  pageNumber: number;
  sheetNumber: string;
  fileFormat: FileFormat;
  rawFileUrl: string;
  webViewableUrl: string | null;
  titleBlockStatus: TitleBlockStatus;
  metadata: Record<string, unknown>;
};
export type SetPatch = { status?: SetStatus; error?: string | null; syncedAt?: string; metadata?: Record<string, unknown> };

/** Everything the pipeline needs from the outside world. The Supabase one is in store.ts; tests use one in memory. */
export interface PipelineStore {
  getSet(setId: string): Promise<BlueprintSet | null>;
  patchSet(setId: string, patch: SetPatch): Promise<void>;
  download(path: string): Promise<Uint8Array>;
  putFile(path: string, bytes: Uint8Array, contentType: string): Promise<void>;
  signedUrl(path: string, seconds: number): Promise<string>;
  listSheets(setId: string): Promise<BlueprintSheet[]>;
  /** Adds a sheet; a sheet already saved for that page of that set is left as it is. */
  addSheet(draft: SheetDraft): Promise<void>;
  saveTitleBlock(sheet: BlueprintSheet, status: TitleBlockStatus, block: TitleBlock | null, note?: string): Promise<void>;
}

export type ProcessOptions = {
  /** Reads a title block; null when no reader is set up. */
  reader: TitleBlockReader | null;
  /** How long this run may work before handing over to the next one. */
  budgetMs?: number;
  concurrency?: number;
  now?: () => number;
};
export type ProcessResult = { status: "ready" | "failed" | "processing"; sheets: number; unread: number; error?: string };

export async function processSet(store: PipelineStore, setId: string, opts: ProcessOptions): Promise<ProcessResult> {
  const now = opts.now ?? Date.now, deadline = now() + (opts.budgetMs ?? 220_000);
  const outOfTime = () => now() >= deadline;
  try {
    const set = await store.getSet(setId);
    if (!set) throw new Error("Plan set not found.");
    if (!set.rawFileUrl) throw new Error("This plan set has no file.");
    // The file is read with the access of whoever asked, so it must be this set's own file and nothing else.
    if (set.rawFileUrl !== rawSetPath(set.projectId, set.id, set.fileFormat)) throw new Error("This plan set's file is not where it should be.");
    let sheets = await store.listSheets(setId);

    if (set.fileFormat === "pdf") {
      const known = Number(set.metadata.pageCount) || 0;
      if (!known || sheets.length < known) {
        const doc = await openPdf(await store.download(set.rawFileUrl));
        const pageCount = doc.getPageCount();
        if (!pageCount) throw new Error("This PDF has no pages.");
        if (known !== pageCount) await store.patchSet(setId, { metadata: { ...set.metadata, pageCount } });
        const have = new Set(sheets.map((s) => s.pageNumber ?? 0));
        for await (const page of splitPages(doc, have)) {
          const path = sheetPath(set.projectId, set.id, page.pageNumber);
          await store.putFile(path, page.bytes, "application/pdf");
          await store.addSheet({
            setId, pageNumber: page.pageNumber, sheetNumber: `Page ${page.pageNumber}`, fileFormat: "pdf",
            rawFileUrl: path, webViewableUrl: path, titleBlockStatus: "pending",
            metadata: { pageSizePt: { width: Math.round(page.widthPt), height: Math.round(page.heightPt) } },
          });
          if (outOfTime()) break;
        }
        sheets = await store.listSheets(setId);
        if (sheets.length < pageCount) return { status: "processing", sheets: sheets.length, unread: sheets.length };
      }
    } else if (!sheets.length) {
      // A CAD or BIM file is one sheet until something can open it.
      const translation = await translateCad(set.fileFormat, set.rawFileUrl);
      await store.addSheet({
        setId, pageNumber: 1, sheetNumber: (set.fileName || set.name).replace(/\.[a-z0-9]+$/i, "").slice(0, 80) || "Model",
        fileFormat: set.fileFormat, rawFileUrl: set.rawFileUrl, webViewableUrl: translation.webViewablePath,
        titleBlockStatus: "skipped", metadata: { translation },
      });
      sheets = await store.listSheets(setId);
    }

    const pending = sheets.filter((s) => s.titleBlockStatus === "pending");
    let unread = pending.length;
    const reader = opts.reader;
    const readOne = async (sheet: BlueprintSheet) => {
      if (!reader) return store.saveTitleBlock(sheet, "skipped", null, "No title block reader is set up.");
      try {
        if (!inSetFolder(sheet.rawFileUrl, set.projectId, set.id)) throw new Error("This sheet's file is not in its plan set.");
        const block = await reader(await store.signedUrl(sheet.rawFileUrl, 600));
        await store.saveTitleBlock(sheet, block ? "read" : "unreadable", block);
      } catch (e) {
        await store.saveTitleBlock(sheet, "unreadable", null, e instanceof Error ? e.message.slice(0, 300) : "Could not read the title block.");
      }
    };
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(opts.concurrency ?? 4, pending.length) }, async () => {
      while (next < pending.length && !outOfTime()) { await readOne(pending[next++]); unread--; }
    }));
    if (unread > 0) return { status: "processing", sheets: sheets.length, unread };

    const latest = await store.getSet(setId);
    await store.patchSet(setId, {
      status: "ready", error: null, syncedAt: new Date(now()).toISOString(),
      metadata: { ...(latest?.metadata ?? set.metadata), sheetCount: sheets.length },
    });
    return { status: "ready", sheets: sheets.length, unread: 0 };
  } catch (e) {
    const error = (e instanceof Error ? e.message : "Processing failed.").slice(0, 500);
    await store.patchSet(setId, { status: "failed", error }).catch(() => {});
    return { status: "failed", sheets: 0, unread: 0, error };
  }
}
