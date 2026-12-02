// Adapted from LifePath app/api/guestbook/[token]/route.ts @ f664ba8
import { NextRequest, NextResponse } from "next/server";
import { serviceClient } from "@/lib/core/service-client";
import { boundedForm, prepareUpload, saveUpload, tokenHash, uploadFailure } from "@/lib/core/guest-upload-server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;
const headers = { "Cache-Control": "private, no-store", "Referrer-Policy": "no-referrer", "X-Robots-Tag": "noindex, nofollow" };
const reply = (body: object, status = 200) => NextResponse.json(body, { status, headers });

/** The link's token travels in a header, so it never lands in an address or a log. */
export async function GET(req: NextRequest) {
  if (req.nextUrl.searchParams.has("status")) return reply({ on: !!serviceClient() });
  const db = serviceClient(), hash = tokenHash(req.headers.get("x-upload-token"));
  if (!db) return reply({ error: "Uploads are not turned on yet." }, 503);
  const { data, error } = hash ? await db.rpc("guest_upload_page", { p_token_hash: hash }) : { data: null, error: null };
  if (error) return reply({ error: "This page could not load. Please try again." }, 503);
  return data ? reply(data) : reply({ error: "This link is not available." }, 404);
}
export async function POST(req: NextRequest) {
  const db = serviceClient(), hash = tokenHash(req.headers.get("x-upload-token"));
  if (!db) return reply({ error: "Uploads are not turned on yet." }, 503);
  if (!hash) return reply({ error: "This link is not available." }, 404);
  try {
    // An unknown or closed link is refused before the photos are read.
    const page = await db.rpc("guest_upload_page", { p_token_hash: hash });
    if (page.error) throw page.error;
    if (!page.data) return reply({ error: "This link is not available." }, 404);
    await saveUpload(db, hash, await prepareUpload(await boundedForm(req)));
    return reply({ ok: true }, 201);
  } catch (e) { const f = uploadFailure(e); return reply({ error: f.message }, f.status); }
}
