// Adapted from LifePath app/api/checkout/webhook/route.ts @ f664ba8
import { NextResponse } from "next/server";
import { serviceClient } from "@/lib/core/service-client";
import { stripe } from "@/lib/core/billing";
import { handlePlanEvent } from "@/lib/core/billing-webhook";

export const dynamic = "force-dynamic";
/** The only place a purchase is recorded. Stripe signs every delivery and sends it again after any answer but 2xx. */
export async function POST(req: Request) {
  const api = stripe(), secret = process.env.STRIPE_WEBHOOK_SECRET, db = serviceClient(), signature = req.headers.get("stripe-signature");
  if (!api || !secret || !db) return NextResponse.json({ error: "Not set up" }, { status: 503 });
  if (!signature) return NextResponse.json({ error: "Missing signature" }, { status: 400 });
  let event;
  try { event = api.webhooks.constructEvent(await req.text(), signature, secret); } catch { return NextResponse.json({ error: "Invalid signature" }, { status: 400 }); }
  const error = await handlePlanEvent(event, api, db);
  if (error) { console.error("[billing] event failed", event.type, event.id, error); return NextResponse.json({ error: "Could not record" }, { status: 500 }); }
  return NextResponse.json({ received: true });
}
