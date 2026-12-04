// Adapted from LifePath lib/plan-prices.ts @ f664ba8
// Shown on /billing, approved by the owner Dec 3 2026. Checkout charges the Stripe price, so the two must match.
export const PLANS = {
  crew: { label: "Crew", perSeat: "$29", priceEnv: "STRIPE_PRICE_CREW" },
  company: { label: "Company", perSeat: "$49", priceEnv: "STRIPE_PRICE_COMPANY" },
} as const;
export type Plan = keyof typeof PLANS;
export const isPlan = (v: unknown): v is Plan => typeof v === "string" && Object.hasOwn(PLANS, v);
/** The plan a Stripe price belongs to; null for a price we do not know (an old or hand-made one). */
export const planForPrice = (price: string | null | undefined): Plan | null => (Object.keys(PLANS) as Plan[]).find((p) => !!price && process.env[PLANS[p].priceEnv]?.trim() === price) ?? null;
export const MAX_SEATS = 500;
