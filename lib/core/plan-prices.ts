// Adapted from LifePath lib/plan-prices.ts @ f664ba8
// Shown on /billing. Null until the owner confirms the plan names and prices; checkout always charges the Stripe price.
export const PLANS = {
  crew: { label: "Crew", perSeat: null as string | null, priceEnv: "STRIPE_PRICE_CREW" },
  company: { label: "Company", perSeat: null as string | null, priceEnv: "STRIPE_PRICE_COMPANY" },
} as const;
export type Plan = keyof typeof PLANS;
export const isPlan = (v: unknown): v is Plan => typeof v === "string" && Object.hasOwn(PLANS, v);
export const MAX_SEATS = 500;
