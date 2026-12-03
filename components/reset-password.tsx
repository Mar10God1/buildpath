"use client";

import { FormEvent, useEffect, useRef, useState } from "react";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { recoveryTokens } from "@/lib/core/recovery-link";
import { BuildPathLogo } from "@/components/buildpath-logo";

const EXPIRED = "This reset link is missing, used or expired. Ask for a new one from the sign-in page.";

/** Uses only the account in the emailed link, never one already signed in on this browser. */
export function ResetPassword() {
  const client = useRef<SupabaseClient | null>(null), started = useRef(false);
  const [email, setEmail] = useState(""), [password, setPassword] = useState(""), [again, setAgain] = useState("");
  const [state, setState] = useState<"checking" | "ready" | "bad" | "done">("checking"), [message, setMessage] = useState(""), [busy, setBusy] = useState(false);

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const tokens = recoveryTokens(window.location.hash);
    window.history.replaceState(null, "", window.location.pathname);
    const fail = () => { setState("bad"); setMessage(EXPIRED); };
    const open = async () => {
      if (!tokens) return fail();
      const s = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!, { auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false, storageKey: "bp-password-reset" } });
      const r = await s.auth.setSession(tokens);
      if (r.error || !r.data.user) return fail();
      client.current = s; setEmail(r.data.user.email || ""); setState("ready");
    };
    open().catch(fail);
  }, []);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (password !== again) { setMessage("The two passwords don’t match."); return; }
    setBusy(true); setMessage("");
    try {
      const r = await client.current!.auth.updateUser({ password });
      if (r.error) { setMessage(r.error.message); return; }
      setState("done"); setMessage("Password changed. Sign in with your new password.");
    } catch { setMessage("That did not go through. Please try again."); } finally { setBusy(false); }
  }

  return (
    <main className="auth-layout">
      <section className="auth-side">
        <BuildPathLogo/>
        <div className="auth-card">
          <span className="setup-kicker">ACCOUNT RECOVERY</span>
          <h1>Choose a new password</h1>
          {state === "checking" && <p>Checking your link…</p>}
          {state === "ready" && <p>For {email}</p>}
          {state === "ready" ? <form className="auth-form" onSubmit={submit}>
            <input type="email" name="email" autoComplete="username" value={email} readOnly hidden />
            <label>New password<input type="password" autoComplete="new-password" required minLength={10} value={password} onChange={(e) => setPassword(e.target.value)} /></label>
            <label>New password again<input type="password" autoComplete="new-password" required minLength={10} value={again} onChange={(e) => setAgain(e.target.value)} /></label>
            {message && <div className="form-message" role="status">{message}</div>}
            <button className="primary-action" type="submit" disabled={busy}>{busy ? "Working…" : "Change password"}</button>
          </form> : message && <div className="form-message" role="status">{message}</div>}
          <a className="auth-switch" style={{ display: "block", textAlign: "center" }} href="/login">Back to sign in</a>
        </div>
      </section>
      <section className="auth-hero"><div><h2>Connect every part of your build.</h2><div className="auth-hero-accent"/></div></section>
    </main>
  );
}
