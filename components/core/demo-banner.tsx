"use client";
import { useEffect, useState } from "react";
import { DEMO_STORAGE_KEY, isDemoWindow } from "@/lib/core/demo";

export function DemoBanner() {
  const [on, setOn] = useState(false);
  useEffect(() => setOn(isDemoWindow() && !window.location.pathname.startsWith("/demo")), []);
  if (!on) return null;
  function leave() {
    if (window.top && window.top !== window) { window.top.location.href = "/login"; return; }
    window.name = "";
    try { window.sessionStorage.removeItem(DEMO_STORAGE_KEY); } catch { /* nothing kept */ }
    window.location.href = "/login";
  }
  return <div role="note" className="demo-banner"><span>Demo: a made-up builder. Look around; nothing can be changed.</span><button type="button" onClick={leave}>Start your own</button></div>;
}
