"use client";
import { useEffect, useRef, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import { DEMO_STORAGE_KEY, DEMO_WINDOW } from "@/lib/core/demo";

/** Opens the demo in this window only. The visitor's own sign-in is kept elsewhere and is not touched. */
export function DemoStart() {
  const started = useRef(false), [error, setError] = useState("");
  async function open() {
    setError("");
    try {
      window.name = DEMO_WINDOW;
      window.sessionStorage.removeItem(DEMO_STORAGE_KEY);
      const r = await fetch("/api/demo", { method: "POST" }), b = await r.json();
      if (!r.ok) return setError(b.error);
      const s = await createClient().auth.setSession(b);
      if (s.error) return setError("The demo could not open. Please try again.");
      window.location.replace("/");
    } catch { setError("The demo could not open. Please try again."); }
  }
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    // A sign-in that did not hold sends the window back here: stop, so it cannot go round and round.
    const back = new URLSearchParams(window.location.search).has("again");
    let last = 0;
    try { last = Number(window.sessionStorage.getItem("bp-demo-at")); window.sessionStorage.setItem("bp-demo-at", String(Date.now())); } catch { /* the retry button still works */ }
    if (back && Date.now() - last < 20_000) setError("The demo isn’t available right now."); else void open();
  }, []);
  return <main className="setup-shell"><section className="setup-card"><h1>BuildPath demo</h1>
    {error ? <><p role="status">{error}</p><button className="primary-action" onClick={() => void open()}>Try again</button></> : <p>Opening the demo…</p>}
  </section></main>;
}
