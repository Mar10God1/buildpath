"use client";

// The lock control: lists a record's lockable fields with their current values, lets a manager lock or unlock each,
// and shows what an automatic update last tried to put in a locked field. The database enforces the lock
// (private.guard_locked_fields); this is only the switch. Locking needs manage_project.
import { useCallback, useEffect, useState } from "react";
import { createClient } from "@/lib/supabase/client";
import { LOCKABLE, findingValue, lockPaths, type FieldLock, type LockFinding, type LockableTable } from "@/lib/core/field-locks";

const SOURCE_LABEL: Record<string, string> = {
  ai_draft: "an AI draft", nightly_ai: "the nightly AI pass", ai_guess: "an AI guess", spreadsheet: "a spreadsheet import", quickbooks: "QuickBooks",
  buildertrend: "a Buildertrend import", jobtread: "a JobTread import", document: "an uploaded document", undo: "an Undo", unknown: "an automatic update",
};
const sourceLabel = (s: string | null) => SOURCE_LABEL[(s || "unknown").split(":")[0]] || "an automatic update";

function current(table: LockableTable, field: string, row: Record<string, unknown> | null): string {
  const cols = lockPaths(table, field) || [];
  if (!cols.length) return table === "companies" && field === "tax_id" ? "EIN and tax classification on the vendor profile" : "";
  if (!row) return "";
  const picked = Object.fromEntries(cols.map((c) => [c, row[c]]));
  if (field === "contract_value" || field === "amount") {
    const v = row[cols[0]];
    return v == null || v === "" ? "Not set" : Number(v).toLocaleString("en-US", { style: "currency", currency: "USD" });
  }
  if (field === "scope") {
    const lines = Array.isArray(row.line_items) ? row.line_items.length : 0;
    return [row.title, lines + (lines === 1 ? " line" : " lines")].filter(Boolean).join(" · ");
  }
  const text = findingValue(picked);
  return text === "blank" ? "Not set" : text;
}

export function FieldLocks({ table, id, canManage = true, title = "Locked fields", onLocks }: {
  table: LockableTable; id: string; canManage?: boolean; title?: string;
  /** Told which fields are locked whenever that changes, so a form can make their inputs read-only. */
  onLocks?: (fields: string[]) => void;
}) {
  const [locks, setLocks] = useState<FieldLock[]>([]);
  const [findings, setFindings] = useState<LockFinding[]>([]);
  const [row, setRow] = useState<Record<string, unknown> | null>(null);
  const [busy, setBusy] = useState("");
  const [msg, setMsg] = useState("");
  const fields = Object.entries(LOCKABLE[table]) as [string, string][];

  const load = useCallback(async () => {
    const s = createClient();
    const cols = ["id", ...new Set(fields.flatMap(([f]) => lockPaths(table, f) || []))].join(",");
    const [l, f, r] = await Promise.all([
      s.from("locked_fields").select("id,source_table,source_id,field,locked_by,locked_at").eq("source_table", table).eq("source_id", id),
      s.from("lock_findings").select("id,source_table,source_id,field,locked_value,found_value,found_source,found_at").eq("source_table", table).eq("source_id", id),
      s.from(table).select(cols).eq("id", id).maybeSingle(),
    ]);
    if (l.error) { setMsg(l.error.message); return; }
    const next = (l.data || []) as FieldLock[];
    setLocks(next); setFindings(((f.data || []) as unknown) as LockFinding[]); setRow(((r.data || null) as unknown) as Record<string, unknown> | null);
    onLocks?.(next.map((x) => x.field));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [table, id]);
  useEffect(() => { void load(); }, [load]);

  async function toggle(field: string, lock: FieldLock | undefined) {
    setBusy(field); setMsg("");
    const s = createClient();
    const r = lock
      ? await s.from("locked_fields").delete().eq("id", lock.id).select("id")
      : await s.from("locked_fields").insert({ source_table: table, source_id: id, field }).select("id");
    setBusy("");
    if (r.error || !r.data?.length) { setMsg(r.error && !/row-level security/i.test(r.error.message) ? r.error.message : "Only someone who can edit project configuration can lock or unlock a field."); return; }
    await load();
  }
  async function dismiss(finding: LockFinding) {
    const r = await createClient().from("lock_findings").delete().eq("id", finding.id);
    if (r.error) { setMsg(r.error.message); return; }
    setFindings((list) => list.filter((x) => x.id !== finding.id));
  }

  return (
    <div className="field-locks">
      <div className="panel-title"><div><p className="eyebrow">SETTLED FACTS</p><h3>{title}</h3></div><span className="panel-copy">{locks.length} of {fields.length} locked</span></div>
      <p className="panel-copy">Lock a value once it is settled, such as a signed contract amount. Nothing changes a locked value, not an import, an AI draft or an edit, until someone unlocks it.</p>
      <div className="module-control-list">
        {fields.map(([field, label]) => {
          const lock = locks.find((x) => x.field === field), finding = findings.find((x) => x.field === field);
          return (
            <div key={field}>
              <span>
                <strong>{lock ? "🔒 " : ""}{label}</strong>
                <small>{current(table, field, row) || " "}{lock ? " · locked " + new Date(lock.locked_at).toLocaleDateString() : ""}</small>
                {lock && finding && (
                  <small className="lock-finding">
                    {sourceLabel(finding.found_source)} wanted {findingValue(finding.found_value)} on {new Date(finding.found_at).toLocaleDateString()}. The locked value was kept.{" "}
                    {canManage && <button type="button" className="text-button" onClick={() => dismiss(finding)}>Dismiss</button>}
                  </small>
                )}
              </span>
              {canManage
                ? <button type="button" className="secondary-action" disabled={busy === field} aria-pressed={!!lock} onClick={() => toggle(field, lock)}>{busy === field ? "Saving…" : lock ? "Unlock" : "Lock"}</button>
                : <span className="status-chip">{lock ? "Locked" : "Not locked"}</span>}
            </div>
          );
        })}
      </div>
      {msg && <div className="form-message">{msg}</div>}
    </div>
  );
}
