"use client";
import { useEffect, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import { BuildPathLogo } from "@/components/buildpath-logo";
export default function SharedJoinPage() {
  const [msg, setMsg] = useState("Checking your invite…"), [login, setLogin] = useState(false);
  useEffect(() => { void (async () => {
    const token = new URLSearchParams(window.location.search).get("token"), s = createClient();
    if (!token) return setMsg("This invite link is missing its code.");
    if (!(await s.auth.getUser()).data.user) { setLogin(true); return setMsg("Sign in, or make a free account with the email that was invited."); }
    const r = await s.rpc("accept_guest_invite", { p_token: token });
    if (r.error) return setMsg("This link is not valid for your account. Use the email that was invited and confirm it, or ask for a new link.");
    window.location.replace("/shared?job=" + encodeURIComponent(String(r.data)));
  })(); }, []);
  return <main className="field-join-shell"><section className="field-join-card"><BuildPathLogo /><p className="eyebrow">SHARED JOB</p><h1>See the job</h1><p role="status">{msg}</p>
    {login && <button className="primary-action" onClick={() => { window.location.href = "/login?next=" + encodeURIComponent(window.location.pathname + window.location.search); }}>Sign in / create account →</button>}</section></main>;
}
