import { NextRequest, NextResponse, after } from "next/server";
import { supabaseForRequest } from "@/lib/supabase/server";
import { UploadRefused, beginDirectUpload } from "@/lib/ingestion/adapters/directUpload";
import { processSet } from "@/lib/ingestion/core/pipeline";
import { ProcessRequest, UploadRequest } from "@/lib/ingestion/core/schema";
import { supabaseStore } from "@/lib/ingestion/core/store";
import { titleBlockReader } from "@/lib/ingestion/processors/titleBlockOcr";

export const runtime = "nodejs";
export const maxDuration = 300;
/** A long set is read over several runs, each handing over to the next. This many runs is over an hour of work. */
const MAX_HOPS = 20;

const bad = (error: string, status: number) => NextResponse.json({ error }, { status });

/**
 * POST { projectId, fileName, fileSize, name? }: records a plan set and returns a one-time link for sending its file
 * straight to storage:
 *   supabase.storage.from(upload.bucket).uploadToSignedUrl(upload.path, upload.token, file, { contentType: upload.contentType })
 * Then call PUT with the setId.
 */
export async function POST(req: NextRequest) {
  const auth = await supabaseForRequest(req);
  if (!auth) return bad("Unauthorized", 401);
  const body = UploadRequest.safeParse(await req.json().catch(() => null));
  if (!body.success) return bad(body.error.issues[0]?.message || "Invalid upload", 400);
  try {
    return NextResponse.json(await beginDirectUpload(auth.supabase, body.data), { status: 201 });
  } catch (e) {
    if (e instanceof UploadRefused) return bad(e.message, e.status);
    return bad("Could not start the upload.", 500);
  }
}

/**
 * PUT { setId }: the file is in storage; split it into sheets and read their title blocks. Answers at once and does
 * the work after the response. Watch blueprint_sets.status for 'ready' or 'failed'; calling again retries a failure.
 */
export async function PUT(req: NextRequest) {
  const auth = await supabaseForRequest(req);
  if (!auth) return bad("Unauthorized", 401);
  const body = ProcessRequest.safeParse(await req.json().catch(() => null));
  if (!body.success) return bad("Invalid plan set", 400);
  const { setId, lease, hop = 0 } = body.data;
  const store = supabaseStore(auth.supabase);
  try {
    const set = await store.getSet(setId);
    if (!set) return bad("Not found", 404);
    if (set.status === "ready") return NextResponse.json({ setId, status: "ready" });
    if (!set.rawFileUrl || !(await store.fileExists(set.rawFileUrl))) return bad("Upload the file first.", 409);
    const mine = await store.claimSet(setId, lease);
    // Someone else is already working on it, or this person may view the set but not change it.
    if (!mine) return NextResponse.json({ setId, status: set.status }, { status: set.status === "processing" ? 202 : 403 });

    const next = new URL("/api/ingestion/upload", req.url), authorization = req.headers.get("authorization")!;
    after(async () => {
      const result = await processSet(store, setId, { reader: titleBlockReader(auth.supabase) });
      if (result.status !== "processing") return;
      if (hop >= MAX_HOPS) return store.patchSet(setId, { status: "failed", error: "This plan set took too long to read. Try again to carry on." }).catch(() => {});
      await fetch(next, {
        method: "PUT", headers: { Authorization: authorization, "Content-Type": "application/json" },
        body: JSON.stringify({ setId, lease: mine, hop: hop + 1 }),
      }).catch(() => {});
    });
    return NextResponse.json({ setId, status: "processing" }, { status: 202 });
  } catch {
    return bad("Could not start processing.", 500);
  }
}
