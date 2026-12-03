// Adapted from LifePath app/api/billing/checkout/route.ts @ f664ba8
import { NextRequest, NextResponse } from "next/server";
import { supabaseForRequest } from "@/lib/supabase/server";
import { serviceClient } from "@/lib/core/service-client";
import { billingEnabled, planPrice, stripe } from "@/lib/core/billing";
import { PLAN_KIND } from "@/lib/core/billing-webhook";
import { MAX_SEATS, isPlan } from "@/lib/core/plan-prices";
import { stripeErrorSummary } from "@/lib/core/stripe-error";

export const dynamic = "force-dynamic";
const no = (error: string, status: number) => NextResponse.json({ error }, { status });

/** Opens Stripe Checkout for a new plan, or Stripe's own page to change or cancel one. Company owners only. */
export async function POST(req: NextRequest) {
  if (!billingEnabled()) return no("Not found", 404);
  const auth = await supabaseForRequest(req);
  if (!auth) return no("Please sign in.", 401);
  const api = stripe(), db = serviceClient(), body = await req.json().catch(() => null);
  if (!api || !db) return no("Billing is not set up yet.", 503);
  const org = body?.organization_id, back = req.nextUrl.origin + "/billing";
  if (typeof org !== "string" || !/^[0-9a-f-]{36}$/i.test(org)) return no("Choose a company.", 400);
  const status = await auth.supabase.rpc("company_billing_status", { p_org: org });
  if (status.error) return no("Only the company owner can change billing.", 403);
  try {
    if (body.action === "manage") {
      const c = await db.rpc("company_billing_customer", { p_org: org });
      if (!c.data) return no("There is no plan to change yet.", 409);
      return NextResponse.json({ url: (await api.billingPortal.sessions.create({ customer: c.data, return_url: back })).url });
    }
    if (status.data.current) return no("This company already has a plan. Use Change or cancel.", 409);
    const { plan, seats } = body, price = isPlan(plan) ? planPrice(plan) : null;
    if (!isPlan(plan) || !price) return no("That plan is not for sale.", 400);
    if (!Number.isInteger(seats) || seats < status.data.people || seats > MAX_SEATS) return no("Choose a seat for each person in the company (" + status.data.people + ").", 400);
    const metadata = { kind: PLAN_KIND, organization_id: org, user_id: auth.user.id, plan };
    const s = await api.checkout.sessions.create({ mode: "subscription", line_items: [{ price, quantity: seats }], client_reference_id: org, customer_email: auth.user.email, metadata, subscription_data: { metadata }, success_url: back + "?done", cancel_url: back });
    return s.url ? NextResponse.json({ url: s.url }) : no("Checkout could not open. Please try again.", 502);
  } catch (e) { console.error("[billing]", stripeErrorSummary(e)); return no("Checkout could not open. Please try again.", 502); }
}
