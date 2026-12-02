/** Where to go after signing in: a page on this site, or the fallback. Never another site or a script address. */
export function safeNext(next: string | null, origin: string, fallback = "/setup"): string {
  if (!next || !next.startsWith("/")) return fallback;
  try { const u = new URL(next, origin); return u.origin === origin && !u.pathname.startsWith("//") ? u.pathname + u.search + u.hash : fallback; } catch { return fallback; }
}
