// Adapted from LifePath lib/billing.ts @ f664ba8. Server only.
import Stripe from "stripe";
import { PLANS, type Plan } from "./plan-prices";

/** Off until the owner approves Stripe and sets BILLING_ENABLED=true with the Stripe keys and price ids. */
export const billingEnabled = () => process.env.BILLING_ENABLED === "true";
export const planPrice = (plan: Plan) => process.env[PLANS[plan].priceEnv]?.trim() || null;
let client: Stripe | null = null;
export function stripe() {
  const key = process.env.STRIPE_SECRET_KEY;
  if (!billingEnabled() || !key) return null;
  return (client ??= new Stripe(key));
}
