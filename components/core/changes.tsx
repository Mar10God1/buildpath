// Adapted from LifePath components/automatic-changes.tsx @ f664ba8
"use client";

// Everything BuildPath did automatically on a job, newest first, each with Undo; values it found that disagree with
// the record, with a one-tap pick; and where each date and dollar amount came from. Reads and writes run as the
// signed-in person, so the database decides what they see and what they may undo.
import { useCallback, useEffect, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import { automationLabel, sourceWords, type AutomationEntry } from "@/lib/core/automation";
import { recentAutomation, undoAutomation } from "@/lib/core/automation-server";
import { DISAGREEMENT_COLUMNS, disagreementValue, fieldColumns, fieldLabel, openDisagreement, type Disagreement, type DisagreementRow } from "@/lib/core/fact-disagreements";
import { isLockedError, lockedColumns } from "@/lib/core/field-locks";

const PAGE = 40;
type Fact = { id: string; source_table: string; source_id: string; field: string; before_value: unknown; after_value: unknown; after_score: number | null; after_source: string | null; via: string; document_id: string | null; created_at: string };
type Found = Disagreement & { title: string };
const when = (t: string) => new Date(t).toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });
const asObject = (v: unknown) => (v && typeof v === "object" ? (v as Record<string, unknown>) : {});

export function Changes({ projectId, refresh }: { projectId: string; refresh: () => void }) {
  const [entries, setEntries] = useState<AutomationEntry[]>([]);
  const [more, setMore] = useState(false);
  const [found, setFound] = useState<Found[]>([]);
  const [facts, setFacts] = useState<Fact[]>([]);
  const [titles, setTitles] = useState<Record<string, string>>({});
  const [docs, setDocs] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState("");
  const [msg, setMsg] = useState("");
  const [loading, setLoading] = useState(true);

  const load = useCallback(async () => {
    const s = createClient();
    try {
      const [list, dis, hist] = await Promise.all([
        recentAutomation(s, projectId, { limit: PAGE }),
        s.from("fact_disagreements").select(DISAGREEMENT_COLUMNS).eq("project_id", projectId).order("found_at", { ascending: false }).limit(100),
        s.from("record_fact_history").select("id,source_table,source_id,field,before_value,after_value,after_score,after_source,via,document_id,created_at").eq("project_id", projectId).neq("field", "*").order("created_at", { ascending: false }).limit(60),
      ]);
      const rows = (dis.data || []) as unknown as DisagreementRow[];
      const history = (hist.data || []) as unknown as Fact[];
      const ids = [...new Set([...rows, ...history].map((r) => r.source_id))];
      const docIds = [...new Set(history.map((f) => f.document_id).filter((x): x is string => !!x))];
      const tables = [...new Set(rows.map((r) => r.source_table))];
      const [names, documents, locks, ...current] = await Promise.all([
        ids.length ? s.from("records").select("source_id,title").in("source_id", ids) : Promise.resolve({ data: [] }),
        docIds.length ? s.from("evidence").select("id,title").in("id", docIds) : Promise.resolve({ data: [] }),
        s.from("locked_fields").select("source_table,source_id,field").eq("project_id", projectId),
        ...tables.map((t) => s.from(t).select("*").in("id", rows.filter((r) => r.source_table === t).map((r) => r.source_id))),
      ]);
      const byId = Object.fromEntries(((names.data || []) as { source_id: string; title: string }[]).map((n) => [n.source_id, n.title]));
      const now = new Map<string, Record<string, unknown>>();
      current.forEach((c, i) => ((c.data || []) as Record<string, unknown>[]).forEach((r) => now.set(tables[i] + r.id, r)));
      const held = (locks.data || []) as { source_table: string; source_id: string; field: string }[];
      setFound(rows.flatMap((d) => {
        const cols = lockedColumns(d.source_table, held.filter((l) => l.source_table === d.source_table && l.source_id === d.source_id).map((l) => l.field));
        const open = openDisagreement(now.get(d.source_table + d.source_id), d, cols);
        return open ? [{ ...open, title: byId[d.source_id] || "A record" }] : [];
      }));
      setEntries(list); setMore(list.length === PAGE); setFacts(history); setTitles(byId);
      setDocs(Object.fromEntries(((documents.data || []) as { id: string; title: string | null }[]).map((d) => [d.id, d.title || "a document"])));
    } catch (e) { setMsg(e instanceof Error ? e.message : "Could not load changes."); }
    setLoading(false);
  }, [projectId]);
  useEffect(() => { void load(); }, [load]);

  async function older() {
    try {
      const next = await recentAutomation(createClient(), projectId, { limit: PAGE, before: entries.at(-1)?.created_at });
      setEntries((l) => [...l, ...next]); setMore(next.length === PAGE);
    } catch (e) { setMsg(e instanceof Error ? e.message : "Could not load more."); }
  }
  async function undo(entry: AutomationEntry, batch: boolean) {
    setBusy(entry.id + (batch ? "all" : "")); setMsg("");
    try {
      const s = createClient();
      const { data } = await s.auth.getUser();
      const r = await undoAutomation(s, data.user?.id ?? null, entry.id, { batch });
      setMsg(r.kept ? `Undid ${r.undone}. ${r.kept} stayed: ${r.reason}` : "Undone.");
      await load(); refresh();
    } catch (e) { setMsg(e instanceof Error ? e.message : "Could not undo that."); }
    setBusy("");
  }
  async function answer(d: Found, use: boolean) {
    setBusy(d.id); setMsg("");
    const s = createClient();
    if (use) {
      // A person's own choice, so it is saved as one (score 9).
      const r = await s.from(d.source_table).update(d.incoming).eq("id", d.source_id).select("id");
      if (r.error || !r.data?.length) { setMsg(r.error ? (isLockedError(r.error) ? r.error.message : "Could not save that: " + r.error.message) : "You do not have access to change that."); setBusy(""); return; }
    }
    const r = await s.from("fact_disagreements").update({ dismissed_at: new Date().toISOString(), dismissed_value: d.incoming }).eq("id", d.id).select("id");
    if (r.error || !r.data?.length) setMsg("You do not have access to answer that.");
    await load(); refresh(); setBusy("");
  }

  const batchCount = new Map<string, number>();
  for (const e of entries) if (e.batch_id && e.can_undo) batchCount.set(e.batch_id, (batchCount.get(e.batch_id) || 0) + 1);
  const offered = new Set<string>();

  if (loading) return <section className="panel"><p className="panel-copy">Loading changes…</p></section>;
  return (
    <div className="changes">
      {msg && <div className="form-message" role="status">{msg}</div>}
      {found.length > 0 && (
        <section className="panel">
          <div className="panel-title"><div><p className="eyebrow">PICK ONE</p><h3>Sources disagree</h3></div><span className="panel-copy">{found.length}</span></div>
          <ul className="change-list">
            {found.map((d) => (
              <li key={d.id}>
                <span>
                  <strong>{d.title}: {fieldLabel(d.field)}</strong>
                  <small>The job says {disagreementValue(d.field, d.stored)}. {sourceWords(d.source).replace(/^./, (c) => c.toUpperCase())} says {disagreementValue(d.field, d.incoming)}.</small>
                </span>
                <span className="change-actions">
                  <button type="button" className="secondary-action" disabled={busy === d.id} onClick={() => answer(d, false)}>Keep {disagreementValue(d.field, d.stored)}</button>
                  <button type="button" className="secondary-action" disabled={busy === d.id} onClick={() => answer(d, true)}>Use {disagreementValue(d.field, d.incoming)}</button>
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}
      <section className="panel">
        <div className="panel-title"><div><p className="eyebrow">DONE FOR YOU</p><h3>Automatic changes</h3></div></div>
        <p className="panel-copy">Everything BuildPath did on its own. Undo puts it back, keeps anything you changed since, and BuildPath will not make the same suggestion again.</p>
        {!entries.length && <p className="panel-copy">Nothing yet.</p>}
        <ul className="change-list">
          {entries.map((e) => {
            const n = e.batch_id ? batchCount.get(e.batch_id) || 0 : 0;
            const all = n > 1 && e.can_undo && !offered.has(e.batch_id!);
            if (all) offered.add(e.batch_id!);
            return (
              <li key={e.id} className={e.undone_at ? "undone" : ""}>
                <span>
                  <strong>{e.title}</strong>
                  <small>{automationLabel(e.kind)} · from {sourceWords(e.source)} · {when(e.created_at)}{e.detail ? " · " + e.detail : ""}</small>
                </span>
                <span className="change-actions">
                  {e.undone_at ? <small>Undone {when(e.undone_at)}</small> : e.can_undo && (
                    <>
                      {all && <button type="button" className="text-button" disabled={!!busy} onClick={() => undo(e, true)}>Undo all {n}</button>}
                      <button type="button" className="secondary-action" disabled={!!busy} onClick={() => undo(e, false)}>{busy === e.id ? "Undoing…" : "Undo"}</button>
                    </>
                  )}
                </span>
              </li>
            );
          })}
        </ul>
        {more && <button type="button" className="text-button" onClick={older}>Show older</button>}
      </section>
      <section className="panel">
        <details>
          <summary><strong>Where dates and amounts came from</strong></summary>
          {!facts.length && <p className="panel-copy">No values have changed yet.</p>}
          <ul className="change-list">
            {facts.map((f) => {
              const before = asObject(f.before_value), after = asObject(f.after_value);
              const known = fieldColumns(f.source_table, f.field).length > 0;
              return (
                <li key={f.id}>
                  <span>
                    <strong>{titles[f.source_id] || "A record"}: {fieldLabel(f.field)}</strong>
                    <small>
                      {known ? disagreementValue(f.field, before) + " → " + disagreementValue(f.field, after) : "Changed"} · {f.via === "undo" ? "an Undo" : sourceWords(f.after_source)}
                      {f.after_score ? " · confidence " + f.after_score + " of 10" : ""}{f.document_id && docs[f.document_id] ? " · " + docs[f.document_id] : ""} · {when(f.created_at)}
                    </small>
                  </span>
                </li>
              );
            })}
          </ul>
        </details>
      </section>
    </div>
  );
}
