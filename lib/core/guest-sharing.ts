// Adapted from LifePath lib/sharing-levels.ts @ f664ba8. The database decides what is shared (private.guest_sections); this mirrors it for the screens.
export const SECTIONS = ["progress", "schedule", "photos", "selections", "change_orders", "contract"] as const;
export type Section = (typeof SECTIONS)[number];
export const SECTION_LABELS: Record<Section, string> = { progress: "Progress", schedule: "Schedule", photos: "Progress photos", selections: "Selections", change_orders: "Change orders sent to the client", contract: "Contract amount" };
export type Level = "basics" | "selections" | "money" | "custom";
export const LEVELS: Record<Level, { name: string; blurb: string }> = {
  basics: { name: "Basics", blurb: "Progress, schedule and progress photos." },
  selections: { name: "Selections", blurb: "Basics plus selections." },
  money: { name: "Money", blurb: "Selections plus sent change orders and the contract amount." },
  custom: { name: "Custom", blurb: "Only the parts you tick." },
};
export const NEVER_SHARED = "Internal notes, margins, sub pricing and other bids are never shared.";
export const GUEST_KINDS = { client: "Client", sub: "Sub", inspector: "Inspector", other: "Other" } as const;
export const UPLOAD_LIMITS = { photos: 5, photoBytes: 3 * 1024 * 1024, requestBytes: 4 * 1024 * 1024, note: 2000, name: 80 } as const;
