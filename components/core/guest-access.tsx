// Adapted from LifePath sharing levels and item_shares @ f664ba8
"use client";
import { FormEvent, useCallback, useEffect, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import { GUEST_KINDS, LEVELS, NEVER_SHARED, SECTIONS, SECTION_LABELS, type Level, type Section } from "@/lib/core/guest-sharing";

type Guest = { id: string; email: string; name: string | null; kind: keyof typeof GUEST_KINDS; level: Level; sections: Section[]; trade: string | null; status: string };
type Share = { guest_id: string; kind: string; item_id: string };
type Link = { id: string; label: string; closed_at: string | null; expires_at: string };
type Item = { id: string; kind: "change_order" | "document"; title: string };

export function GuestAccess({ projectId }: { projectId: string }) {
  const [guests, setGuests] = useState<Guest[]>([]), [shares, setShares] = useState<Share[]>([]), [links, setLinks] = useState<Link[]>([]), [items, setItems] = useState<Item[]>([]);
  const [uploadsOn, setUploadsOn] = useState<boolean | null>(null), [msg, setMsg] = useState(""), [url, setUrl] = useState(""), [busy, setBusy] = useState(false);
  const [email, setEmail] = useState(""), [name, setName] = useState(""), [kind, setKind] = useState<Guest["kind"]>("client"), [level, setLevel] = useState<Level>("basics"), [parts, setParts] = useState<Section[]>([]), [trade, setTrade] = useState(""), [label, setLabel] = useState("");

  const load = useCallback(async () => {
    const s = createClient();
    const [g, i, l, c, d] = await Promise.all([
      s.from("project_guests").select("id,email,name,kind,level,sections,trade,status").eq("project_id", projectId).neq("status", "revoked").order("created_at"),
      s.from("guest_item_shares").select("guest_id,kind,item_id"),
      s.from("guest_upload_links").select("id,label,closed_at,expires_at").eq("project_id", projectId).order("created_at", { ascending: false }),
      s.from("change_orders").select("id,number,title").eq("project_id", projectId).in("status", ["sent", "approved", "declined"]).order("number"),
      s.from("evidence").select("id,title").eq("project_id", projectId).order("created_at", { ascending: false }).limit(200),
    ]);
    if (g.error) setMsg("Could not load who this job is shared with.");
    setGuests((g.data || []) as Guest[]); setShares((i.data || []) as Share[]); setLinks((l.data || []) as Link[]);
    setItems([...((c.data || []) as { id: string; number: number | null; title: string }[]).map((x) => ({ id: x.id, kind: "change_order" as const, title: "Change order " + (x.number ?? "") + ": " + x.title })),
      ...((d.data || []) as { id: string; title: string | null }[]).map((x) => ({ id: x.id, kind: "document" as const, title: x.title || "Document" }))]);
  }, [projectId]);
  useEffect(() => { void load(); fetch("/api/guest-upload?status").then((r) => r.json()).then((b) => setUploadsOn(!!b.on)).catch(() => setUploadsOn(false)); }, [load]);

  async function call(fn: string, args: Record<string, unknown>, done: string) {
    setBusy(true); setMsg(""); setUrl("");
    const r = await createClient().rpc(fn, args);
    setBusy(false); setMsg(r.error ? r.error.message : done); await load();
    return r.error ? null : (r.data ?? true);
  }
  async function invite(e: FormEvent) {
    e.preventDefault();
    if (kind === "sub" && !trade.trim()) return setMsg("Enter the sub's trade, so they see only their own work.");
    const r = (await call("invite_guest", { p_project: projectId, p_email: email, p_name: name, p_kind: kind, p_level: kind === "sub" ? "basics" : level, p_sections: level === "custom" && kind !== "sub" ? parts : null, p_trade: trade }, "Link made. Copy it and send it to them. It works once, only for that email, for 14 days.")) as { token: string } | null;
    if (r) { setUrl(window.location.origin + "/shared/join?token=" + r.token); setEmail(""); setName(""); }
  }
  async function makeLink(e: FormEvent) {
    e.preventDefault();
    const token = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(24)))).replace(/\+/g, "-").replace(/\//g, "_");
    const hash = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)))).map((b) => b.toString(16).padStart(2, "0")).join("");
    if (await call("create_guest_upload_link", { p_project: projectId, p_label: label, p_token_hash: hash }, "Upload link made. Copy it now; it is not shown again. Anyone with it can send photos for 90 days.")) { setUrl(window.location.origin + "/send#" + token); setLabel(""); }
  }
  const pick = (list: Section[], onChange: (s: Section[]) => void) => SECTIONS.map((x) => <label key={x} style={{ display: "flex", gap: 6, fontSize: 12 }}><input type="checkbox" checked={list.includes(x)} onChange={(e) => onChange(e.target.checked ? [...list, x] : list.filter((y) => y !== x))} />{SECTION_LABELS[x]}</label>);

  return (
    <section className="panel page-panel">
      <div className="panel-title"><div><p className="eyebrow">OUTSIDE THE TEAM</p><h3>Share this job</h3></div></div>
      <p className="panel-copy">Clients, subs and inspectors get a free, read-only page. {NEVER_SHARED}</p>
      {msg && <p role="status" className="form-message">{msg}</p>}
      {url && <p><input readOnly value={url} aria-label="Link" onFocus={(e) => e.target.select()} style={{ width: "100%" }} /><button type="button" className="secondary-action" onClick={() => void navigator.clipboard.writeText(url)}>Copy link</button></p>}
      <form onSubmit={invite} style={{ display: "grid", gap: 8 }}>
        <input type="email" required placeholder="Email" value={email} onChange={(e) => setEmail(e.target.value)} />
        <input placeholder="Name" maxLength={120} value={name} onChange={(e) => setName(e.target.value)} />
        <select aria-label="Who they are" value={kind} onChange={(e) => setKind(e.target.value as Guest["kind"])}>{Object.entries(GUEST_KINDS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
        {kind === "sub" ? <input required placeholder="Trade, exactly as on the schedule" maxLength={120} value={trade} onChange={(e) => setTrade(e.target.value)} />
          : <select aria-label="What they see" value={level} onChange={(e) => setLevel(e.target.value as Level)}>{Object.entries(LEVELS).map(([k, v]) => <option key={k} value={k}>{v.name}: {v.blurb}</option>)}</select>}
        {kind !== "sub" && level === "custom" && pick(parts, setParts)}
        <button className="primary-action" disabled={busy}>Make invite link</button>
      </form>
      <ul className="change-list">{guests.map((g) => {
        const mine = shares.filter((x) => x.guest_id === g.id);
        return <li key={g.id}><span><strong>{g.name || g.email}</strong><small>{GUEST_KINDS[g.kind]}{g.trade ? " · " + g.trade : ""} · {g.status === "active" ? "joined" : "invited"} · {g.sections.length ? g.sections.map((x) => SECTION_LABELS[x]).join(", ") : "only the items below"}</small>
          {g.kind !== "sub" && <select aria-label={"What " + g.email + " sees"} value={g.level} disabled={busy} onChange={(e) => void call("set_guest_access", { p_guest: g.id, p_level: e.target.value, p_sections: e.target.value === "custom" ? g.sections : null }, "Saved.")}>{Object.entries(LEVELS).map(([k, v]) => <option key={k} value={k}>{v.name}</option>)}</select>}
          {g.kind !== "sub" && g.level === "custom" && pick(g.sections, (s) => void call("set_guest_access", { p_guest: g.id, p_level: "custom", p_sections: s }, "Saved."))}
          {mine.map((x) => <small key={x.item_id} style={{ display: "block" }}>{items.find((i) => i.id === x.item_id)?.title || "An item"} <button type="button" className="text-button" disabled={busy} onClick={() => void call("share_item", { p_guest: g.id, p_kind: x.kind, p_item: x.item_id, p_on: false }, "No longer shared.")}>Stop sharing</button></small>)}
          <select aria-label={"Share one item with " + g.email} value="" disabled={busy} onChange={(e) => { const i = items.find((x) => x.id === e.target.value); if (i) void call("share_item", { p_guest: g.id, p_kind: i.kind, p_item: i.id, p_on: true }, "Shared."); }}><option value="">Share one item…</option>{items.filter((i) => !mine.some((x) => x.item_id === i.id)).map((i) => <option key={i.id} value={i.id}>{i.title}</option>)}</select>
        </span><span className="change-actions"><button type="button" className="secondary-action" disabled={busy} onClick={() => void call("revoke_guest", { p_guest: g.id }, "Access taken away.")}>Remove</button></span></li>;
      })}</ul>
      <h4>Photo upload links</h4>
      <p className="panel-copy">Anyone with the link can send photos and a note with just a first name. They see nothing on the job.</p>
      {uploadsOn === false && <p className="form-message">Upload links are off until a Supabase secret key is added to the host.</p>}
      {uploadsOn && <form onSubmit={makeLink} style={{ display: "flex", gap: 8 }}><input required maxLength={80} placeholder="Who it is for" value={label} onChange={(e) => setLabel(e.target.value)} /><button className="primary-action" disabled={busy}>Make upload link</button></form>}
      <ul className="change-list">{links.map((l) => { const open = !l.closed_at && new Date(l.expires_at) > new Date(); return <li key={l.id}><span><strong>{l.label}</strong><small>{open ? "Open" : "Closed"}</small></span>{open && <span className="change-actions"><button type="button" className="secondary-action" disabled={busy} onClick={() => void call("close_guest_upload_link", { p_link: l.id }, "Closed.")}>Close</button></span>}</li>; })}</ul>
    </section>
  );
}
