// CAD and BIM files (DWG, DXF, RVT, IFC) cannot be shown in a browser as they are. Translating them needs Autodesk
// Model Derivative or an IFC parser, which arrive with the Autodesk adapter (Phase 3). Until then the file is kept
// as it came and the sheet says so.
import type { FileFormat } from "../core/schema";

export type CadTranslation = { status: "not_configured" | "queued" | "done"; webViewablePath: string | null; note: string };

export async function translateCad(format: FileFormat, _rawPath: string): Promise<CadTranslation> {
  return {
    status: "not_configured",
    webViewablePath: null,
    note: `${format.toUpperCase()} files are stored but cannot be previewed yet.`,
  };
}
