/** The tokens in an emailed password-reset link, or null when the address is anything else. */
export function recoveryTokens(hash: string): { access_token: string; refresh_token: string } | null {
  const p = new URLSearchParams(hash.replace(/^#/, ""));
  const access_token = p.get("access_token"), refresh_token = p.get("refresh_token");
  return p.get("type") === "recovery" && access_token && refresh_token ? { access_token, refresh_token } : null;
}
