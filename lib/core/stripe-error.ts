// Ported from LifePath lib/stripe-error.ts @ f664ba8
/** What to log about a failed Stripe call. Never the message: Stripe repeats the value it was sent, so a misplaced secret
 *  would end up in the logs. */
export function stripeErrorSummary(error: unknown): string {
  const e = (error && typeof error === "object" ? error : {}) as Record<string, unknown>;
  const parts: [string, unknown][] = [["type", e.type], ["code", e.code], ["status", e.statusCode], ["param", e.param], ["request", e.requestId]];
  const safe = parts.filter(([, v]) => typeof v === "string" || typeof v === "number").map(([k, v]) => `${k}=${String(v).slice(0, 80)}`);
  return safe.length ? safe.join(" ") : "non-Stripe error";
}
