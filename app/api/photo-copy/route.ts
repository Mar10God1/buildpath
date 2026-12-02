import { NextRequest, NextResponse } from "next/server";
import { supabaseForRequest } from "@/lib/supabase/server";
import { Unsupported, isCopySize, renderDisplayCopy } from "@/lib/core/photo-display-copies-server";

export const runtime = "nodejs";
export const maxDuration = 30;

/** GET ?id=<capture>&size=thumb|card|display|large : a small copy of one field photo, read with the viewer's own access. */
export async function GET(req: NextRequest) {
  const auth = await supabaseForRequest(req);
  if (!auth) return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  const id = req.nextUrl.searchParams.get("id") || "", size = req.nextUrl.searchParams.get("size") || "thumb";
  if (!/^[0-9a-f-]{36}$/i.test(id) || !isCopySize(size)) return NextResponse.json({ error: "Invalid photo" }, { status: 400 });
  const row = await auth.supabase.from("field_submissions").select("storage_path,media_type").eq("id", id).maybeSingle();
  if (row.error || !row.data?.storage_path || !String(row.data.media_type || "").startsWith("image/")) return NextResponse.json({ error: "Not found" }, { status: 404 });
  const file = await auth.supabase.storage.from("field-capture").download(row.data.storage_path);
  if (file.error || !file.data) return NextResponse.json({ error: "Not found" }, { status: 404 });
  try {
    const copy = await renderDisplayCopy(new Uint8Array(await file.data.arrayBuffer()), size);
    return new NextResponse(new Uint8Array(copy), {
      headers: { "Content-Type": "image/webp", "Cache-Control": "private, max-age=86400", Vary: "Authorization", "X-Content-Type-Options": "nosniff" },
    });
  } catch (e) {
    if (e instanceof Unsupported) return NextResponse.json({ error: e.message }, { status: 415 });
    return NextResponse.json({ error: "Could not make a copy" }, { status: 500 });
  }
}
