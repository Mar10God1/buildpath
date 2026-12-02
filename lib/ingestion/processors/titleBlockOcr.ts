// Reads the sheet number, title, discipline and revision from one sheet's title block. Server-only.
// Claude is given the single-page PDF itself (by a short-lived signed link), so it sees the drawing as an image and
// any text the PDF carries.
import { aiConfigured, claudeStructured } from "../../ai/claude";
import type { AiAccount } from "../../ai/limits";
import { DISCIPLINES, TitleBlock, disciplineFromSheetNumber } from "../core/schema";

export type TitleBlockReader = (sheetPdfUrl: string) => Promise<TitleBlock | null>;

const SYSTEM = `You read title blocks on construction drawings. The title block is usually along the right edge or in the bottom-right corner of the sheet.
Report only what is printed on the sheet. If a value is not there, return an empty string for it (null for the revision date). Never guess a sheet number from the drawing's content.`;

type Raw = { sheet_number: string; sheet_title: string; discipline: string; revision: string; revision_date: string | null };

/** Tidies what the model returned. Null when the sheet has no readable sheet number. */
export function normalizeTitleBlock(raw: Raw): TitleBlock | null {
  const sheetNumber = String(raw.sheet_number || "").trim().replace(/\s+/g, " ").slice(0, 40);
  if (!sheetNumber) return null;
  const discipline = (DISCIPLINES as readonly string[]).includes(raw.discipline) && raw.discipline !== "Other"
    ? (raw.discipline as TitleBlock["discipline"])
    : disciplineFromSheetNumber(sheetNumber);
  return TitleBlock.parse({
    sheetNumber,
    sheetTitle: String(raw.sheet_title || "").trim().replace(/\s+/g, " ").slice(0, 200),
    discipline,
    revision: String(raw.revision || "").trim().slice(0, 40),
    revisionDate: raw.revision_date ? String(raw.revision_date).trim().slice(0, 40) || null : null,
  });
}

/**
 * The reader to use, or null when AI is not set up (sheets are then kept with their page number as a name). Each sheet
 * counts as one document read for the person who started it; past a limit, the sheet keeps its page number and says why.
 */
export function titleBlockReader(supabase: AiAccount["supabase"]): TitleBlockReader | null {
  if (!aiConfigured()) return null;
  return async (sheetPdfUrl) => {
    const raw = await claudeStructured<Raw>({
      account: { supabase, feature: "documents" },
      system: SYSTEM,
      prompt: "Read the title block of this drawing sheet.",
      toolName: "title_block",
      toolDescription: "sheet_number (e.g. A-101), sheet_title (e.g. First Floor Plan), discipline, revision (e.g. Rev 2, IFC) and revision_date as printed.",
      schema: {
        properties: {
          sheet_number: { type: "string" },
          sheet_title: { type: "string" },
          discipline: { type: "string", enum: [...DISCIPLINES] },
          revision: { type: "string" },
          revision_date: { type: ["string", "null"] },
        },
        required: ["sheet_number", "sheet_title", "discipline", "revision", "revision_date"],
      },
      documents: [sheetPdfUrl],
    });
    return normalizeTitleBlock(raw);
  };
}
