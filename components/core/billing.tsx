"use client";
import { useEffect, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import { callApi } from "@/components/job-page";
import { PLANS, type Plan } from "@/lib/core/plan-prices";

type Status = { people: number; current: { plan: Plan; seats: number; status: string; period_end: string | null } | null };
export function Billing() {
  const [orgs, setOrgs] = useState<{ id: string; name: string }[]>([]), [org, setOrg] = useState(""), [status, setStatus] = useState<Status | null>(null), [seats, setSeats] = useState(1), [msg, setMsg] = useState(""), [busy, setBusy] = useState(false);
  useEffect(() => { void (async () => {
    const s = createClient(), u = (await s.auth.getUser()).data.user;
    if (!u) { window.location.href = "/login?next=/billing"; return; }
    if (new URLSearchParams(window.location.search).has("done")) setMsg("Thank you. Your plan shows here once Stripe confirms the payment.");
    const m = await s.from("organization_members").select("organization_id").eq("user_id", u.id).eq("role", "owner");
    const r = await s.from("organizations").select("id,name").in("id", (m.data || []).map((x) => x.organization_id)).order("name");
    setOrgs(r.data || []); setOrg(r.data?.[0]?.id || "");
  })(); }, []);
  useEffect(() => { if (!org) return; let gone = false; setStatus(null); createClient().rpc("company_billing_status", { p_org: org }).then((r) => { if (gone) return; if (r.error) setMsg(r.error.message); else { setStatus(r.data); setSeats(Math.max(1, r.data.people)); } }); return () => { gone = true; }; }, [org]);
  async function go(body: object) {
    setBusy(true); setMsg("");
    const r = await callApi<{ url?: string }>("/api/billing", { organization_id: org, ...body });
    if (r.ok && r.data.url) window.location.href = r.data.url; else { setMsg(r.data.error || "Please try again."); setBusy(false); }
  }
  return <main className="landing-page"><h1>Plans and billing</h1>
    {orgs.length > 1 && <label>Company <select value={org} onChange={(e) => setOrg(e.target.value)}>{orgs.map((o) => <option key={o.id} value={o.id}>{o.name}</option>)}</select></label>}
    {msg && <p role="status" className="form-message">{msg}</p>}
    {status?.current && <section className="panel"><h3>{PLANS[status.current.plan].label}: {status.current.seats} seats ({status.current.status})</h3><button className="primary-action" disabled={busy} onClick={() => void go({ action: "manage" })}>Change or cancel</button></section>}
    {status && !status.current && <><label>Seats <input type="number" min={Math.max(1, status.people)} max={500} value={seats} onChange={(e) => setSeats(Number(e.target.value))} /></label>
      <section className="landing-points">{(Object.keys(PLANS) as Plan[]).map((p) => <div key={p}><h2>{PLANS[p].label}</h2><p>{PLANS[p].perSeat ? PLANS[p].perSeat + " per person each month" : "The price is shown before you pay."}</p><button className="primary-action" disabled={busy} onClick={() => void go({ plan: p, seats })}>Choose {PLANS[p].label}</button></div>)}</section></>}
    <p><a href="/">Back to jobs</a></p></main>;
}
