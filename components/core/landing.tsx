"use client";
import { useEffect, useState } from "react";
import { BuildPathLogo } from "@/components/buildpath-logo";
import { DEMO_WINDOW } from "@/lib/core/demo";

const POINTS = [
  ["Snap it", "Take jobsite photos and talk through the day. BuildPath files them on the right job."],
  ["It writes it", "Daily logs and change orders are drafted from what your crew sent in."],
  ["Keep the record", "Photos, documents, dates and costs stay together, with Undo for anything done automatically."],
];
/** The front page for anyone not signed in. The demo opens only when asked, so a visit alone never signs anyone in. */
export function Landing() {
  const [on, setOn] = useState(false), [open, setOpen] = useState(false);
  useEffect(() => { fetch("/api/demo").then((r) => r.json()).then((b) => setOn(!!b.on)).catch(() => undefined); }, []);
  return <main className="landing-page">
    <header><BuildPathLogo/><a className="secondary-action" href="/login">Sign in</a></header>
    <section className="landing-intro"><h1>Less paperwork for builders</h1>
      <p>Snap photos and talk through the day. BuildPath writes the daily logs, drafts the change orders and keeps the job record for small builders and remodelers.</p>
      <p><a className="primary-action" href="/login">Create an account</a>{on && !open && <button type="button" className="secondary-action" onClick={() => setOpen(true)}>Open the live demo</button>}</p></section>
    {open && <section className="landing-demo"><iframe name={DEMO_WINDOW} src="/demo" title="BuildPath live demo"/><p><a href="/demo" target={DEMO_WINDOW + "-tab"}>Open the demo full screen</a></p></section>}
    <section className="landing-points">{POINTS.map(([h, p]) => <div key={h}><h2>{h}</h2><p>{p}</p></div>)}</section>
  </main>;
}
