// Splits a multi-page plan set into one PDF per sheet. Pages are produced one at a time so only the source and a
// single page are held in memory together.
import { PDFDocument } from "pdf-lib";

export type SplitPage = { pageNumber: number; pageCount: number; bytes: Uint8Array; widthPt: number; heightPt: number };

export async function openPdf(source: Uint8Array): Promise<PDFDocument> {
  try {
    // Many plan sets carry an owner password that only limits printing; their pages can still be copied.
    return await PDFDocument.load(source, { ignoreEncryption: true, updateMetadata: false });
  } catch {
    throw new Error("This file could not be read as a PDF.");
  }
}

/** Each page of `doc` as its own PDF, skipping the page numbers in `skip` (already split on an earlier run). */
export async function* splitPages(doc: PDFDocument, skip: ReadonlySet<number> = new Set()): AsyncGenerator<SplitPage> {
  const pageCount = doc.getPageCount();
  for (let i = 0; i < pageCount; i++) {
    const pageNumber = i + 1;
    if (skip.has(pageNumber)) continue;
    const out = await PDFDocument.create();
    const [page] = await out.copyPages(doc, [i]);
    out.addPage(page);
    const { width, height } = page.getSize();
    yield { pageNumber, pageCount, bytes: await out.save(), widthPt: width, heightPt: height };
  }
}
