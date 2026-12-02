// The starting limits from docs/LIFEPATH_CORE_PORT.md. The database enforces its own copy (private.ai_daily_limits,
// private.spend_caps, private.spend_unit_costs). To change a number, change it here and in a new migration;
// tests/ai-limits.integration.mjs fails until the two agree.
/** Uses per account per day. They reset at midnight Central time. */
export const AI_DAILY_LIMITS={text:150,documents:40,vision:200} as const;
export type AiFeature=keyof typeof AI_DAILY_LIMITS;
/** Cents per month across all accounts. Nothing charges `storage` or `places` yet. */
export const MONTHLY_CAPS_CENTS={ai:2500,storage:1000,places:1000} as const;
/** The most one account may use of a monthly cap, so one account cannot pause AI for everyone. Not the owner. */
export const ACCOUNT_MONTHLY_CENTS={ai:500} as const;
/** What one call is counted as, in cents. Estimates, set above a typical call. */
export const AI_COST_CENTS:Record<AiFeature,number>={text:5,documents:8,vision:10};
