// Adapted from LifePath lib/demo.ts @ f664ba8
// The live demo. The database is what makes it read-only (20261202131000_core_read_only_demo.sql). A demo window keeps its
// sign-in apart from the visitor's own: it is known by window.name, which other tabs and the page around it do not share.
export const DEMO_EMAIL = "demo@buildpath-demo.invalid";
export const DEMO_WINDOW = "bp-demo";
export const DEMO_STORAGE_KEY = "bp-demo-auth";
export const DEMO_READ_ONLY_MESSAGE = "This is a read-only demo, so nothing here can be changed. Create your own account to start a job.";

/** Set BUILDPATH_LIVE_DEMO=off to switch the demo off. */
export const liveDemoEnabled = () => process.env.BUILDPATH_LIVE_DEMO !== "off";
export const isDemoWindow = () => typeof window !== "undefined" && window.name === DEMO_WINDOW;
export const isReadOnlyAccount = (m: unknown) => !!m && typeof m === "object" && (m as Record<string, unknown>).bp_read_only === true;

/** A token's claims, unverified. Only used to refuse sooner: Supabase still checks the token, and a changed one fails. */
export function isReadOnlyToken(token: string | null | undefined): boolean {
  try { return isReadOnlyAccount(JSON.parse(atob((token || "").split(".")[1].replace(/-/g, "+").replace(/_/g, "/"))).app_metadata); } catch { return false; }
}
