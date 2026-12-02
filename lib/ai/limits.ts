// Adapted from LifePath lib/ai-quota.ts @ f664ba8
// Every AI call is counted against the signed-in person's daily limit and the monthly budget before it is made.
import type { SupabaseClient } from "@supabase/supabase-js";
import { AI_DAILY_LIMITS, type AiFeature } from "@/lib/core/spending-limits";

export type AiAccount = { supabase: SupabaseClient; feature: AiFeature };
export type AiRefusal = "off" | "daily" | "account" | "paused" | "unavailable";

const LABELS: Record<AiFeature, string> = { text: "AI writing help", documents: "AI document reading", vision: "AI photo reading" };
const STATUS: Record<AiRefusal, number> = { off: 403, daily: 429, account: 429, paused: 503, unavailable: 503 };

export function aiRefusalMessage(reason: AiRefusal, feature: AiFeature): string {
  if (reason === "off") return "AI help is turned off for your account. You can turn it on under AI help on the job's Overview.";
  if (reason === "daily") return `You've used today's ${LABELS[feature]} (${AI_DAILY_LIMITS[feature]} a day). It resets at midnight Central time.`;
  if (reason === "account") return "You've used your share of this month's AI help. It resets on the 1st. Everything else keeps working.";
  if (reason === "paused") return "AI help is paused until the 1st because BuildPath reached its monthly AI budget. Everything else keeps working.";
  return "AI help is unavailable right now. Please try again in a few minutes.";
}

/** Thrown instead of calling AI. The message is written for the person to read. */
export class AiLimitError extends Error {
  readonly reason: AiRefusal;
  readonly status: number;
  constructor(reason: AiRefusal, feature: AiFeature) {
    super(aiRefusalMessage(reason, feature));
    this.reason = reason;
    this.status = STATUS[reason];
  }
}

/** Counts one use, or throws AiLimitError. If the check itself can't run, AI does not run. */
export async function claimAi({ supabase, feature }: AiAccount): Promise<void> {
  const { data, error } = await supabase.rpc("use_ai", { p_feature: feature });
  if (error || !data) {
    console.error("AI limit check failed", feature, error?.message);
    throw new AiLimitError("unavailable", feature);
  }
  if (data.allowed !== true) throw new AiLimitError(["off", "daily", "account", "paused"].includes(data.reason) ? data.reason : "unavailable", feature);
}

export const aiErrorStatus = (e: unknown) => (e instanceof AiLimitError ? e.status : 500);
