import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
import { test } from "node:test";
import { validateConversationActions } from "../lib/conversation-intelligence.ts";

const require = createRequire(import.meta.url), ts = require("typescript");
const text = "Deliver twelve sheets of drywall Friday. I will send the proposal tomorrow. The price is [unclear].";
const action = { kind: "material_request", title: "Drywall delivery", source_quote: "Deliver twelve sheets of drywall Friday.",
  fields: [{ key: "quantity", value: "twelve", source_quote: "twelve sheets of drywall", needs_confirmation: false },
    { key: "date", value: "2026-10-30", source_quote: "Friday", needs_confirmation: false }], missing_info: ["Delivery address"] };

test("spoken values remain grounded; invented normalization becomes unknown", () => {
  const result = validateConversationActions({ actions: [action] }, text);
  assert.equal(result[0].fields[0].value, "twelve");
  assert.equal(result[0].fields[1].value, null);
  assert.equal(result[0].fields[1].needs_confirmation, true);
});
test("fabricated quotations, unclear passages, and unsupported action kinds are rejected", () => {
  assert.deepEqual(validateConversationActions({ actions: [
    { ...action, source_quote: "Order fifty sheets." }, { ...action, source_quote: "The price is [unclear]." },
    { ...action, kind: "send_payment" },
  ] }, text), []);
  assert.throws(() => validateConversationActions(null, text));
});

// Exercise the route's authentication, review gate, persistence, retry and idempotency
// against a database double. No live user data or paid model calls are used.
function fixture() {
  const state = { authorized: true, allow: true, reviewed: true, calls: 0, fail: false,
    jobs: [], candidates: [], feedback: [], evidence: { id: "10000000-0000-4000-a000-000000000001", project_id: "20000000-0000-4000-a000-000000000001", raw_text: text,
      metadata: { source: "conversation_intelligence", transcript_reviewed: true }, storage_path: null } };
  const db = {
    rpc: async (fn, args) => fn === "rejected_automation_keys" ? { data: state.feedback.filter(f => f.kind === args.p_kind && args.p_keys.includes(f.subject_key)).map(f => f.subject_key), error: null } : ({ data: { upload_documents: state.allow, view_documents: state.allow }, error: null }),
    from(table) {
      const q = { action: "select", filters: [], values: null, options: null, one: false,
        select(_columns, options) { this.options = options; return this; },
        eq(key, value) { this.filters.push([key, value]); return this; },
        insert(values) { this.action = "insert"; this.values = values; return this; },
        update(values) { this.action = "update"; this.values = values; return this; },
        upsert(values) { this.action = "upsert"; this.values = values; return this; },
        single() { this.one = true; return this; }, maybeSingle() { this.one = true; return this; },
        then(resolve, reject) {
          try {
            state.evidence.metadata.transcript_reviewed = state.reviewed;
            const rows = table === "ingestion_jobs" ? state.jobs : table === "extraction_candidates" ? state.candidates : [state.evidence];
            let found = rows.filter(r => this.filters.every(([k, v]) => r[k] === v));
            if (this.action === "insert" || this.action === "upsert") {
              const added = [];
              for (const value of Array.isArray(this.values) ? this.values : [this.values]) {
                if (rows.some(r => r.id === value.id)) {
                  if (this.action === "insert") return Promise.resolve(resolve({ error: { code: "23505" }, data: null }));
                  continue;
                }
                const row = { ...value, created_at: new Date().toISOString() }; rows.push(row); added.push(row);
              }
              found = added;
            } else if (this.action === "update") found.forEach(r => Object.assign(r, this.values));
            return Promise.resolve(resolve({ error: null, data: this.one ? found[0] || null : found, count: found.length }));
          } catch (e) { return Promise.reject(e).then(resolve, reject); }
        },
      };
      return q;
    },
  };
  // The real wrapper that names the route's writes to the confidence gate (it has no imports of its own).
  const automaticWriter = {};
  runInNewContext(ts.transpileModule(readFileSync(new URL("../lib/core/automatic-writer.ts", import.meta.url), "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText,
    { exports: automaticWriter, globalThis: {}, Symbol, Error, Proxy, Reflect, Set, Math, Number });
  // The real check that leaves out suggestions someone already undid.
  const load = (file, deps) => { const out = {}; runInNewContext(ts.transpileModule(readFileSync(new URL(file, import.meta.url), "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText, { exports: out, require: n => deps[n], Set, Error }); return out; };
  const automationServer = load("../lib/core/automation-server.ts", { "./automation": load("../lib/core/automation.ts", {}), "./confidence-scale": {} });
  // The real AI limits.
  const limits = load("../lib/ai/limits.ts", { "@/lib/core/spending-limits": load("../lib/core/spending-limits.ts", {}) });
  const exports = {};
  const code = ts.transpileModule(readFileSync(new URL("../app/api/conversations/extract/route.ts", import.meta.url), "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  runInNewContext(code, { exports, Date, Error,
    require: name => name === "next/server" ? { NextResponse: { json: (data, opts) => new Response(JSON.stringify(data), opts) } }
      : name.endsWith("supabase/server") ? { supabaseForRequest: async () => state.authorized ? { supabase: db, user: { id: "user" } } : null }
      : name.endsWith("ai/claude") ? { aiConfigured: () => true, claudeStructured: async ({ account }) => { if (state.refuse) throw new limits.AiLimitError(state.refuse, account.feature); state.calls++; if (state.fail) throw new Error("Temporary model failure"); return { actions: [action] }; } }
      : name.endsWith("ai/limits") ? limits
      : name.endsWith("core/automation-server") ? automationServer
      : name.endsWith("core/automatic-writer") ? automaticWriter
      : name.endsWith("conversation-intelligence") ? { validateConversationActions, CONVERSATION_SYSTEM: "test", MAX_TRANSCRIPT_LENGTH: 24000, conversationSchema: {} }
      : require(name),
  });
  return { state, post: () => exports.POST(new Request("http://localhost/api/conversations/extract", { method: "POST", body: JSON.stringify({ evidenceId: state.evidence.id }) })) };
}
test("unauthorized, denied project access, and unreviewed transcripts never call the model", async () => {
  for (const [key, value, status] of [["authorized", false, 401], ["allow", false, 403], ["reviewed", false, 400]]) {
    const f = fixture(); f.state[key] = value;
    assert.equal((await f.post()).status, status); assert.equal(f.state.calls, 0);
  }
});
test("extraction writes drafts; repeated processing creates no duplicates", async () => {
  const f = fixture(); assert.equal((await f.post()).status, 200); assert.equal((await f.post()).status, 200);
  assert.equal(f.state.calls, 1); assert.equal(f.state.candidates.length, 1);
  assert.equal(f.state.candidates[0].status, "pending");
  assert.equal(f.state.candidates[0].proposed_value.automation.state, "draft");
  assert.equal(f.state.candidates[0].proposed_value.automation.requires_confirmation, true);
});
test("a suggestion someone undid is not made again", async () => {
  const f = fixture();
  f.state.feedback.push({ project_id: f.state.evidence.project_id, kind: "extraction_candidates", subject_key: "conversation:material_request|drywall delivery" });
  assert.equal((await f.post()).status, 200); assert.equal(f.state.candidates.length, 0); assert.equal(f.state.jobs[0].status, "complete");
});
test("failed model call retains saved evidence and can be retried", async () => {
  const f = fixture(); f.state.fail = true;
  assert.equal((await f.post()).status, 500); assert.equal(f.state.jobs[0].status, "failed");
  assert.equal(f.state.evidence.raw_text, text); f.state.fail = false;
  assert.equal((await f.post()).status, 200); assert.equal(f.state.candidates.length, 1);
});
test("over a limit or with AI turned off, the person is told why and can retry", async () => {
  for (const [reason, status, words] of [["daily", 429, /150 a day/], ["account", 429, /your share/], ["off", 403, /turned off/], ["paused", 503, /paused until the 1st/]]) {
    const f = fixture(); f.state.refuse = reason;
    const r = await f.post();
    assert.equal(r.status, status); assert.match((await r.json()).error, words); assert.equal(f.state.calls, 0);
    f.state.refuse = null; assert.equal((await f.post()).status, 200);
  }
});
test("an AI call is made only after it is counted, and never when refused", async () => {
  const load = (file, deps) => { const out = {}; runInNewContext(ts.transpileModule(readFileSync(new URL(file, import.meta.url), "utf8"), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true } }).outputText, { exports: out, require: n => deps[n], process: { env: { ANTHROPIC_API_KEY: "test" } }, Error, Set, console: { error() {} }, JSON, Math, Object, Array }); return out; };
  const limits = load("../lib/ai/limits.ts", { "@/lib/core/spending-limits": load("../lib/core/spending-limits.ts", {}) });
  let calls = 0;
  class Anthropic { messages = { create: async () => { calls++; return { stop_reason: "end_turn", content: [{ type: "text", text: "{}" }] }; } }; }
  const claude = load("../lib/ai/claude.ts", { "@anthropic-ai/sdk": { __esModule: true, default: Anthropic }, "@/lib/ai/limits": limits });
  const ask = reply => claude.claudeStructured({ account: { supabase: { rpc: async () => reply }, feature: "text" }, system: "s", prompt: "p", toolName: "t", toolDescription: "d", schema: { type: "object", properties: {} } });
  for (const reply of [{ data: { allowed: false, reason: "daily" } }, { data: { allowed: false, reason: "new" } }, { data: null, error: { message: "down" } }, { data: null }]) await assert.rejects(() => ask(reply));
  assert.equal(calls, 0);
  await ask({ data: { allowed: true } }); assert.equal(calls, 1);
});
