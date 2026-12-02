// Adapted from LifePath components/record-merge.tsx @ f664ba8
"use client";

// Likely duplicates (Merge, or These are different) and past merges with Unmerge. Runs as the signed-in person.
import { useCallback, useEffect, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import { findDuplicates, mergeGroup } from "@/lib/core/record-auto-merge";
import type { DuplicateGroup, DuplicateRow, DuplicateTable } from "@/lib/core/record-duplicates";

type Merge = { id: string; source_table: string; keep_id: string; record_ids: string[]; title: string; reason: string | null; automatic: boolean; created_at: string };
const name = (t: DuplicateTable, r: DuplicateRow) => (t === "people" ? [r.first_name, r.last_name].filter(Boolean).join(" ") || String(r.email || "Unnamed person") : String((t === "companies" ? r.name : r.title) || "Untitled"));
const more = (t: DuplicateTable, r: DuplicateRow) => (t === "people" ? [r.title, r.email, r.phone].filter(Boolean).join(", ") : t === "companies" ? String(r.company_type || "").replaceAll("_", " ") : String(r.start_at || "").slice(0, 10));

export function Duplicates({ tables, organizationId, projectId, canMerge, refresh, version }: { tables: readonly DuplicateTable[]; organizationId: string; projectId: string; canMerge: boolean; refresh: () => void; version?: unknown }) {
  const [groups, setGroups] = useState<DuplicateGroup[]>([]);
  const [merges, setMerges] = useState<Merge[]>([]);
  const [busy, setBusy] = useState("");
  const [msg, setMsg] = useState("");
  const key = tables.join();

  const load = useCallback(async () => {
    const s = createClient(), list = key.split(",") as DuplicateTable[];
    const scopeOf = (t: DuplicateTable) => (t === "project_events" ? projectId : organizationId);
    try {
      const [found, past] = await Promise.all([
        canMerge ? Promise.all(list.map((t) => findDuplicates(s, t, scopeOf(t)))) : Promise.resolve([]),
        Promise.all(list.map((t) => s.from("record_merge_history").select("id,source_table,keep_id,record_ids,title,reason,automatic,created_at").eq(t === "project_events" ? "project_id" : "organization_id", scopeOf(t)).eq("source_table", t).eq("kept_apart", false).is("undone_at", null).order("created_at", { ascending: false }).limit(100))),
      ]);
      setGroups(found.flat()); setMerges(past.flatMap((p) => (p.data || []) as Merge[]));
    } catch { /* the page still works without this panel */ }
  }, [key, organizationId, projectId, canMerge]);
  useEffect(() => { void load(); }, [load, version]);

  async function run(id: string, done: string, work: () => Promise<unknown>) {
    setBusy(id); setMsg("");
    try { await work(); setMsg(done); } catch (e) { setMsg(e instanceof Error ? e.message : "Could not save that."); }
    await load(); refresh(); setBusy("");
  }
  const call = async (fn: string, args: Record<string, unknown>) => { const { error } = await createClient().rpc(fn, args); if (error) throw Error(error.message); };

  if (!groups.length && !merges.length && !msg) return null;
  return (
    <section className="panel page-panel">
      <div className="panel-title"><div><p className="eyebrow">DUPLICATES</p><h3>Entered more than once</h3></div></div>
      {msg && <div className="form-message" role="status">{msg}</div>}
      <ul className="change-list">
        {groups.map((g) => {
          const id = g.rows.map((r) => r.id).join();
          return (
            <li key={id}>
              <span><strong>{g.rows.map((r) => name(g.table, r)).join(" / ")}</strong><small>{g.reason}{" · "}{g.rows.map((r) => more(g.table, r) || "no details").join(" / ")}</small></span>
              <span className="change-actions">
                <button type="button" className="text-button" disabled={!!busy} onClick={() => run(id, "Kept as separate records.", () => call("keep_records_apart", { p_table: g.table, p_ids: g.rows.map((r) => r.id) }))}>These are different</button>
                <button type="button" className="secondary-action" disabled={!!busy} onClick={() => run(id, "Merged. You can unmerge it below.", () => mergeGroup(createClient(), g, false))}>{busy === id ? "Merging…" : "Merge"}</button>
              </span>
            </li>
          );
        })}
        {merges.map((m) => (
          <li key={m.id}>
            <span><strong>{m.title || "A record"}</strong><small>{m.record_ids.length} copies merged{m.automatic ? " automatically" : ""}{m.reason ? " · " + m.reason : ""} · {new Date(m.created_at).toLocaleDateString()}</small></span>
            {canMerge && <span className="change-actions"><button type="button" className="secondary-action" disabled={!!busy} onClick={() => run(m.id, "Unmerged. Everything is back where it was.", () => call("undo_record_merge", { p_id: m.id }))}>{busy === m.id ? "Unmerging…" : "Unmerge"}</button></span>}
          </li>
        ))}
      </ul>
    </section>
  );
}

export type MergeNote = { id: string; keep_id: string; record_ids: string[] };
/** The newest merge still standing on each person and company, by the id of the record that was kept. */
export function useMerges(organizationId: string, version: unknown): Map<string, MergeNote> {
  const [map, setMap] = useState<Map<string, MergeNote>>(new Map());
  useEffect(() => {
    let on = true;
    void createClient().from("record_merge_history").select("id,keep_id,record_ids").eq("organization_id", organizationId).eq("kept_apart", false).is("undone_at", null).order("created_at", { ascending: true }).limit(1000)
      .then((r) => { if (on) setMap(new Map(((r.data || []) as MergeNote[]).map((m) => [m.keep_id, m]))); });
    return () => { on = false; };
  }, [organizationId, version]);
  return map;
}
/** "Merged from 2 copies · Unmerge" on one record. */
export function MergedNote({ merge, canMerge, refresh }: { merge: MergeNote | undefined; canMerge: boolean; refresh: () => void }) {
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  if (!merge) return null;
  async function unmerge() {
    setBusy(true); setMsg("");
    const { error } = await createClient().rpc("undo_record_merge", { p_id: merge!.id });
    if (error) setMsg(" " + error.message); else refresh();
    setBusy(false);
  }
  return <small>Merged from {merge.record_ids.length} copies{canMerge && <>{" · "}<button type="button" className="text-button" disabled={busy} onClick={unmerge}>Unmerge</button></>}{msg}</small>;
}
