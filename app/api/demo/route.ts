// Adapted from LifePath app/api/demo/start/route.ts @ f664ba8
import { NextRequest, NextResponse } from "next/server";
import { createClient } from "@supabase/supabase-js";
import { serviceClient } from "@/lib/core/service-client";
import { DEMO_EMAIL, isReadOnlyAccount, liveDemoEnabled } from "@/lib/core/demo";

export const dynamic = "force-dynamic";
const reply = (body: object, status = 200) => NextResponse.json(body, { status, headers: { "Cache-Control": "private, no-store" } });
const recent = new Map<string, number[]>();

export async function GET() { return reply({ on: liveDemoEnabled() && !!serviceClient() }); }

/** Signs in to the demo with a one-time link, made and used here. It only ever opens an account marked read-only. */
export async function POST(req: NextRequest) {
  if (req.headers.get("sec-fetch-site") && req.headers.get("sec-fetch-site") !== "same-origin") return reply({ error: "Please open the demo from BuildPath." }, 403);
  const db = serviceClient();
  if (!liveDemoEnabled() || !db) return reply({ error: "The demo is taking a short break." }, 503);
  const ip = (req.headers.get("x-forwarded-for") || "").split(",")[0], now = Date.now(), seen = (recent.get(ip) || []).filter((t) => now - t < 300_000);
  if (seen.length >= 10) return reply({ error: "Too many tries. Please wait a few minutes." }, 429);
  if (recent.size > 5000) recent.clear();
  recent.set(ip, [...seen, now]);
  // Two visitors at the same moment can cancel each other's link, so one retry.
  for (let i = 0; i < 2; i++) {
    const link = await db.auth.admin.generateLink({ type: "magiclink", email: DEMO_EMAIL });
    if (link.error || !isReadOnlyAccount(link.data.user?.app_metadata)) break;
    const s = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!, { auth: { persistSession: false, autoRefreshToken: false } });
    const r = await s.auth.verifyOtp({ type: "email", token_hash: link.data.properties.hashed_token });
    if (r.data.session && isReadOnlyAccount(r.data.user?.app_metadata)) return reply({ access_token: r.data.session.access_token, refresh_token: r.data.session.refresh_token });
  }
  console.error("Live demo: could not sign in");
  return reply({ error: "The demo isn’t available right now. Please try again in a few minutes." }, 503);
}
