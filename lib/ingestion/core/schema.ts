// The one internal shape every plan set and sheet is normalized into, whatever source it came from.
// Database rows (snake_case, tables blueprint_sets and blueprint_sheets) are converted at the edge by setFromRow and
// sheetFromRow; the rest of the ingestion code only sees these types.
import { z } from "zod";

export const SOURCE_PROVIDERS = ["upload", "google_drive", "sharepoint", "procore", "autodesk_acc", "bluebeam"] as const;
export const SET_STATUSES = ["pending", "processing", "ready", "failed"] as const;
export const DISCIPLINES = ["Architectural", "Structural", "MEP", "Civil", "Landscape", "Other"] as const;
export const FILE_FORMATS = ["pdf", "dwg", "dxf", "rvt", "ifc"] as const;
export const TITLE_BLOCK_STATUSES = ["pending", "read", "unreadable", "skipped"] as const;

export const SourceProvider = z.enum(SOURCE_PROVIDERS);
export const SetStatus = z.enum(SET_STATUSES);
export const Discipline = z.enum(DISCIPLINES);
export const FileFormat = z.enum(FILE_FORMATS);
export const TitleBlockStatus = z.enum(TITLE_BLOCK_STATUSES);
export type SourceProvider = z.infer<typeof SourceProvider>;
export type SetStatus = z.infer<typeof SetStatus>;
export type Discipline = z.infer<typeof Discipline>;
export type FileFormat = z.infer<typeof FileFormat>;
export type TitleBlockStatus = z.infer<typeof TitleBlockStatus>;

/** A drawing package on one job. `tenantId` is the company (organizations.id) that owns the job. */
export const BlueprintSet = z.object({
  id: z.uuid(),
  tenantId: z.uuid(),
  projectId: z.uuid(),
  sourceProvider: SourceProvider,
  externalSetId: z.string().nullable(),
  name: z.string().min(1),
  status: SetStatus,
  fileFormat: FileFormat,
  /** Storage key of the file as it arrived (bucket project-plans). Null for a set that is only a folder of sheets. */
  rawFileUrl: z.string().nullable(),
  fileName: z.string().nullable(),
  fileSize: z.number().int().nonnegative().nullable(),
  error: z.string().nullable(),
  processingStartedAt: z.string().nullable(),
  syncedAt: z.string().nullable(),
  metadata: z.record(z.string(), z.unknown()),
});
export type BlueprintSet = z.infer<typeof BlueprintSet>;

/** One drawing: a page of a PDF set, or a CAD/BIM model. */
export const BlueprintSheet = z.object({
  id: z.uuid(),
  setId: z.uuid(),
  externalSheetId: z.string().nullable(),
  pageNumber: z.number().int().positive().nullable(),
  sheetNumber: z.string().min(1),
  sheetTitle: z.string(),
  discipline: Discipline,
  revision: z.string(),
  revisionDate: z.string().nullable(),
  fileFormat: FileFormat,
  /** Storage key of this sheet's own file. */
  rawFileUrl: z.string().min(1),
  /** Storage key of the copy a browser can show; null until one exists (CAD waits for translation). */
  webViewableUrl: z.string().nullable(),
  titleBlockStatus: TitleBlockStatus,
  metadata: z.record(z.string(), z.unknown()),
});
export type BlueprintSheet = z.infer<typeof BlueprintSheet>;

/** What a title block gives us. Every field is what was read, or empty when it was not there. */
export const TitleBlock = z.object({
  sheetNumber: z.string(),
  sheetTitle: z.string(),
  discipline: Discipline,
  revision: z.string(),
  revisionDate: z.string().nullable(),
});
export type TitleBlock = z.infer<typeof TitleBlock>;

const iso = (v: unknown) => (v == null ? null : v instanceof Date ? v.toISOString() : String(v));
const num = (v: unknown) => (v == null ? null : Number(v));
type Row = Record<string, unknown>;

export function setFromRow(r: Row): BlueprintSet {
  return BlueprintSet.parse({
    id: r.id, tenantId: r.organization_id, projectId: r.project_id, sourceProvider: r.source_provider,
    externalSetId: r.external_set_id ?? null, name: r.name, status: r.status, fileFormat: r.file_format,
    rawFileUrl: r.raw_file_path ?? null, fileName: r.file_name ?? null, fileSize: num(r.file_size),
    error: r.error ?? null, processingStartedAt: iso(r.processing_started_at), syncedAt: iso(r.synced_at),
    metadata: r.metadata ?? {},
  });
}
export function sheetFromRow(r: Row): BlueprintSheet {
  return BlueprintSheet.parse({
    id: r.id, setId: r.set_id, externalSheetId: r.external_sheet_id ?? null, pageNumber: num(r.page_number),
    sheetNumber: r.sheet_number, sheetTitle: r.sheet_title ?? "", discipline: r.discipline, revision: r.revision ?? "",
    revisionDate: r.revision_date ?? null, fileFormat: r.file_format, rawFileUrl: r.raw_file_path,
    webViewableUrl: r.web_viewable_path ?? null, titleBlockStatus: r.title_block_status, metadata: r.metadata ?? {},
  });
}

/** The format a file name says it is, or null for anything that is not a plan file. */
export function formatFromFileName(name: string): FileFormat | null {
  const ext = name.toLowerCase().match(/\.([a-z0-9]+)$/)?.[1];
  return (FILE_FORMATS as readonly string[]).includes(ext ?? "") ? (ext as FileFormat) : null;
}
/** The type to upload a plan file as. Browsers have no type for CAD and BIM files. */
export const contentTypeFor = (f: FileFormat) => (f === "pdf" ? "application/pdf" : "application/octet-stream");

/** Sheet numbers start with a discipline letter by convention (A-101, S-201, M-001). A guess, used when nothing better is known. */
export function disciplineFromSheetNumber(n: string): Discipline {
  const p = n.trim().toUpperCase().match(/^[A-Z]+/)?.[0] ?? "";
  if (!p) return "Other";
  if (/^(FP|FA|FS|MEP|EL|PL)/.test(p)) return "MEP";
  if (p[0] === "A" || p[0] === "I") return "Architectural";
  if (p[0] === "S") return "Structural";
  if ("MEP".includes(p[0])) return "MEP";
  if (p[0] === "C") return "Civil";
  if (p[0] === "L") return "Landscape";
  return "Other";
}

export const PLANS_BUCKET = "project-plans";
/** The bucket takes 200 MB per file. */
export const MAX_PLAN_BYTES = 200 * 1024 * 1024;
/** Every key starts with the job, then the set: the storage rules and the tenant boundary both hang on that. */
export const rawSetPath = (projectId: string, setId: string, format: FileFormat) => `${projectId}/${setId}/source.${format}`;
/** The folder every file of one set lives in. A path outside it does not belong to the set, whatever a row says. */
export const setFolder = (projectId: string, setId: string) => `${projectId}/${setId}/`;
export const inSetFolder = (path: string | null | undefined, projectId: string, setId: string) =>
  typeof path === "string" && path.startsWith(setFolder(projectId, setId)) && !path.split("/").some((part) => part === "" || part === "." || part === "..");
export const sheetPath = (projectId: string, setId: string, page: number) => `${projectId}/${setId}/sheets/${String(page).padStart(4, "0")}.pdf`;

/** Body of POST /api/ingestion/upload. */
export const UploadRequest = z.object({
  projectId: z.uuid(),
  fileName: z.string().trim().min(1).max(255),
  fileSize: z.number().int().positive().max(MAX_PLAN_BYTES, "Plan files can be up to 200 MB"),
  name: z.string().trim().min(1).max(300).optional(),
});
export type UploadRequest = z.infer<typeof UploadRequest>;

/** Body of PUT /api/ingestion/upload: the file is in storage, start (or carry on) reading it. */
export const ProcessRequest = z.object({
  setId: z.uuid(),
  /** Carried between runs of a long job so the next run can pick up where the last one stopped. */
  lease: z.string().optional(),
  hop: z.number().int().min(0).max(50).optional(),
});
export type ProcessRequest = z.infer<typeof ProcessRequest>;
