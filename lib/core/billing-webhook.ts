// Adapted from LifePath lib/billing-webhook.ts @ f664ba8. Server only.
import type Stripe from "stripe";
import type { SupabaseClient } from "@supabase/supabase-js";
import { MAX_SEATS, isPlan, planForPrice } from "./plan-prices";
import { stripeErrorSummary } from "./stripe-error";

export const PLAN_KIND = "company_plan";
const id = (v: string | { id: string } | null | undefined) => (typeof v === "string" ? v : v?.id ?? null);
const end = (s: Stripe.Subscription) => { const e = s.items?.data?.[0]?.current_period_end; return e ? new Date(e * 1000).toISOString() : null; };
const seats = (s: Stripe.Subscription) => Math.min(MAX_SEATS, Math.max(1, s.items?.data?.[0]?.quantity ?? 1));

/** Returns an error message when Stripe should send the event again. Safe to run twice. Events can arrive late or out of
 *  order, so what is saved is always the subscription as Stripe has it now, not as the event described it. */
export async function handlePlanEvent(event: Stripe.Event, api: Stripe, db: SupabaseClient): Promise<string | null> {
  try {
    if (event.type === "checkout.session.completed" || event.type === "checkout.session.async_payment_succeeded") {
      const cs = event.data.object, m = cs.metadata, sub = id(cs.subscription);
      if (m?.kind !== PLAN_KIND || !m.organization_id || !isPlan(m.plan) || !sub) return null;
      const s = await api.subscriptions.retrieve(sub);
      const r = await db.rpc("record_company_checkout", { p_session: cs.id, p_org: m.organization_id, p_user: m.user_id || null, p_plan: planForPrice(id(s.items?.data?.[0]?.price)) ?? m.plan, p_seats: seats(s), p_customer: id(cs.customer), p_subscription: s.id, p_status: s.status, p_period_end: end(s), p_livemode: event.livemode });
      // The company was deleted before Stripe told us: trying again cannot fix it.
      return r.error ? (r.error.code === "23503" ? null : "record checkout: " + r.error.message) : null;
    }
    if (event.type === "customer.subscription.updated" || event.type === "customer.subscription.deleted") {
      const s = await api.subscriptions.retrieve(event.data.object.id);
      const r = await db.rpc("update_company_subscription", { p_subscription: s.id, p_plan: planForPrice(id(s.items?.data?.[0]?.price)), p_status: s.status, p_seats: seats(s), p_period_end: end(s) });
      return r.error ? "update subscription: " + r.error.message : null;
    }
    return null;
  } catch (e) { return "stripe: " + stripeErrorSummary(e); }
}
