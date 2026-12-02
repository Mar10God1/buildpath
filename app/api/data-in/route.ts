// Adapted from LifePath app/api/data/spreadsheet/route.ts @ f664ba8
import { NextRequest, NextResponse } from "next/server";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { SHEETS, editColumns, newRowColumns, planSheet, recordValues, savedRecord, type SavedRecord, type SheetConfig, type SheetPlan } from "@/lib/core/spreadsheet-roundtrip";
import { MAX_UPLOAD_BYTES, WorkbookError, buildWorkbook, readGrids, readWorkbook } from "@/lib/core/spreadsheet-xlsx";
import { detectList, planExport } from "@/lib/core/import-matching";

export const runtime = "nodejs";
export const maxDuration = 60;

type Scope = { projectId: string | null; organizationId: string | null };
const SOURCES = ["spreadsheet", "buildertrend", "jobtread"] as const;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
class Refused extends Error { constructor(m: string, readonly status = 400) { super(m); } }

async function all(query: (from: number, to: number) => PromiseLike<{ data: unknown; error: { message: string } | null }>) {
  const out: Record<string, unknown>[] = [];
  for (let from = 0; ; from += 500) {
    const { data, error } = await query(from, from + 499);
    if (error) throw new Error("Could not read the saved records.");
    const rows = (data || []) as Record<string, unknown>[];
    out.push(...rows);
    if (rows.length < 500) return out;
    if (out.length > 20000) throw new Refused("There are too many records to put in one spreadsheet.");
  }
}

/** Every saved row of one tab that this person can see. */
async function load(s: SupabaseClient, sheet: SheetConfig, scope: Scope): Promise<Map<string, SavedRecord>> {
  const cols = new Set(["id", ...sheet.fields.map((f) => f.key)]);
  if (["project_events", "change_orders", "daily_logs", "people", "companies"].includes(sheet.table)) cols.add("confidence_scores");
  if (sheet.key === "people" || sheet.key === "vendors") cols.add("company_id");
  cols.delete("company");
  const filter = sheet.scope === "self" ? ["id", scope.projectId] : sheet.scope === "project" ? ["project_id", scope.projectId] : ["organization_id", scope.organizationId];
  const rows = await all((a, b) => s.from(sheet.table).select([...cols].join(",")).eq(filter[0]!, filter[1]!).order("id").range(a, b));
  if (sheet.key === "people") {
    const names = new Map((await all((a, b) => s.from("companies").select("id,name").eq("organization_id", scope.organizationId!).order("id").range(a, b))).map((c) => [c.id, c.name]));
    for (const r of rows) r.company = names.get(r.company_id) ?? null;
  }
  // A company's lock also covers its vendor profile.
  const lockTable = sheet.table === "vendor_profiles" ? "companies" : sheet.table;
  const locks = new Map<string, string[]>();
  for (const l of await all((a, b) => s.from("locked_fields").select("id,source_id,field").eq("source_table", lockTable).order("id").range(a, b))) locks.set(String(l.source_id), [...(locks.get(String(l.source_id)) || []), String(l.field)]);
  return new Map(rows.map((r) => [String(r.id), savedRecord(sheet, r, locks.get(String(sheet.table === "vendor_profiles" ? r.company_id : r.id)) || [])]));
}

async function plan(s: SupabaseClient, bytes: Uint8Array, fileName: string, source: string, sheets: SheetConfig[], scope: Scope) {
  const cache = new Map<string, Map<string, SavedRecord>>();
  const saved = async (c: SheetConfig) => { let m = cache.get(c.key); if (!m) { m = await load(s, c, scope); cache.set(c.key, m); } return m; };
  const plans: SheetPlan[] = [], warnings: string[] = [];
  if (source === "spreadsheet") {
    const read = await readWorkbook(bytes, sheets, scope.projectId || scope.organizationId!);
    warnings.push(...read.warnings);
    for (const r of read.sheets) plans.push(planSheet(r.config, r.rows, await saved(r.config)));
  } else {
    const used = new Set<string>();
    for (const g of await readGrids(bytes, fileName)) {
      const found = detectList(g.rows, sheets);
      if (!found) { warnings.push(`“${g.name}” is not a list BuildPath can import here, so it was skipped.`); continue; }
      if (used.has(found.config.key)) { warnings.push(`“${g.name}” is a second ${found.config.label} list, so it was skipped. Upload it separately.`); continue; }
      used.add(found.config.key);
      plans.push(planExport(g.rows, found, await saved(found.config)));
    }
    if (!plans.length) throw new WorkbookError("BuildPath did not recognize this export. It reads schedule, change order, daily log, contact and company lists.");
  }
  return { plans, warnings, saved };
}

/** Form fields: action (export, preview, apply), projectId or organizationId, source, file, and for apply: keys. */
export async function POST(req: NextRequest) {
  try {
    const token = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
    if (!token) throw new Refused("Sign in first.", 401);
    if (Number(req.headers.get("content-length") || 0) > MAX_UPLOAD_BYTES + 400_000) throw new Refused("Choose a file under 4 MB.", 413);
    const s = createClient(process.env.NEXT_PUBLIC_SUPABASE_URL!, process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!, { global: { headers: { Authorization: "Bearer " + token } }, auth: { persistSession: false } });
    const { data: { user } } = await s.auth.getUser(token);
    if (!user) throw new Refused("Sign in first.", 401);
    const form = await req.formData(), text = (k: string) => String(form.get(k) || "");
    const action = text("action"), source = text("source") || "spreadsheet";
    const scope: Scope = { projectId: text("projectId") || null, organizationId: text("organizationId") || null };
    if (!!scope.projectId === !!scope.organizationId || !uuid.test(scope.projectId || scope.organizationId!) || !(SOURCES as readonly string[]).includes(source)) throw new Refused("That request is not valid.");
    const name = scope.projectId
      ? await s.from("projects").select("name").eq("id", scope.projectId).maybeSingle()
      : await s.from("organizations").select("name").eq("id", scope.organizationId!).maybeSingle();
    if (!name.data) throw new Refused("That job or company is unavailable.", 404);
    const sheets = SHEETS.filter((x) => (x.scope === "organization") === !!scope.organizationId);

    if (action === "export") {
      const out = [];
      for (const config of sheets) out.push({ config, rows: [...(await load(s, config, scope))].map(([id, r]) => ({ id, values: recordValues(config, r.raw) })) });
      const bytes = await buildWorkbook(out, scope.projectId || scope.organizationId!, new Date());
      if (bytes.byteLength > 4_400_000) throw new Refused("This is too large to download in one spreadsheet.");
      const file = String(name.data.name).replace(/[^A-Za-z0-9 _-]+/g, "").trim().slice(0, 60) || "BuildPath";
      return new NextResponse(Buffer.from(bytes), { headers: { "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "Content-Disposition": `attachment; filename="${file}.xlsx"`, "Cache-Control": "no-store" } });
    }
    if (action !== "preview" && action !== "apply") throw new Refused("That request is not valid.");
    const file = form.get("file");
    if (!(file instanceof File)) throw new Refused("Choose a file.");
    if (file.size > MAX_UPLOAD_BYTES) throw new Refused("Choose a file under 4 MB.", 413);
    const { plans, warnings, saved } = await plan(s, new Uint8Array(await file.arrayBuffer()), file.name, source, sheets, scope);
    if (action === "preview") return NextResponse.json({ plans, warnings }, { headers: { "Cache-Control": "no-store" } });

    // The plan is worked out again from what is saved now: a key names the value it replaces, so it only matches while that value is still there.
    let keys: Set<string>;
    try { const k = JSON.parse(text("keys")); if (!Array.isArray(k) || k.length > 20000) throw 0; keys = new Set(k.map(String)); } catch { throw new Refused("That request is not valid."); }
    const changes: Record<string, unknown>[] = []; let matched = 0;
    for (const p of plans) {
      const config = SHEETS.find((x) => x.key === p.key)!;
      for (const row of p.rows) {
        if (row.status === "new" && row.values && keys.has(row.key)) { matched++; changes.push({ table: config.table, id: null, set: newRowColumns(config, row.values) }); }
        if (row.status !== "update" || !row.id) continue;
        const chosen = row.changes.filter((c) => keys.has(c.key));
        if (!chosen.length) continue;
        matched += chosen.length;
        const raw = (await saved(config)).get(row.id)!.raw;
        changes.push({ table: config.table, id: row.id, set: editColumns(config, chosen), was: Object.fromEntries(chosen.map((c) => [c.field, raw[c.field] ?? null])), confirmed: chosen.filter((c) => c.confirmed).map((c) => c.field) });
      }
    }
    const stale = keys.size - matched;
    if (!changes.length) return NextResponse.json({ import: null, changed: 0, skipped: stale });
    const r = await s.rpc("apply_spreadsheet_import", { p_project: scope.projectId, p_organization: scope.organizationId, p_source: source, p_file: file.name, p_changes: changes });
    if (r.error) throw new Refused("Nothing was saved. " + r.error.message);
    return NextResponse.json({ ...r.data, skipped: r.data.skipped + stale });
  } catch (e) {
    if (e instanceof WorkbookError) return NextResponse.json({ error: e.message }, { status: 400 });
    if (e instanceof Refused) return NextResponse.json({ error: e.message }, { status: e.status });
    console.error("data-in", e);
    return NextResponse.json({ error: "That did not work. Nothing was saved." }, { status: 500 });
  }
}
