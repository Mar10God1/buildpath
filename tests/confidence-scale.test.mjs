// Ported from LifePath tests/confidence-scale.test.cjs @ f664ba8
// The 10-point confidence scale (lib/core/confidence-scale.ts): one check per rule, the legacy mapping older rows
// fall back to, and the client wrapper every automatic writer uses.
import assert from "node:assert/strict";
import * as c from "../lib/core/confidence-scale.ts";
import * as writer from "../lib/core/automatic-writer.ts";
import { evidenceConfidence } from "../lib/core/evidence-policy.ts";
import { evidenceWinner, strength, strengthLabel } from "../lib/verticals/core/evidence.ts";
const { asAutomaticWriter, writerHeader, declaredSource, WRITER_HEADER } = writer;

const v = (x) => ({ city: x });
// Rule 1: lower never overwrites higher; higher does.
assert.equal(c.decide({ value: v("Austin"), score: 6, source: "receipt" }, { value: v("Dallas"), score: 3, source: "place_lookup" }), "disagree");
assert.equal(c.decide({ value: v("Austin"), score: 3, source: "place_lookup" }, { value: v("Dallas"), score: 6, source: "receipt" }), "write");
// Rule 2: 9 and 10 are never changed automatically, however high the incoming score.
for (const s of [9, 10]) for (const n of [1, 5, 8, 10])
  assert.equal(c.decide({ value: v("Austin"), score: s, source: "team" }, { value: v("Dallas"), score: n, source: "signed_contract" }), "disagree", `stored ${s}, incoming ${n}`);
// Rule 3: equal score keeps the stored value unless the new one is strictly more specific.
assert.equal(c.decide({ value: v("Round Rock"), score: 6, source: "receipt" }, { value: v("Austin"), score: 6, source: "supplier_invoice" }), "disagree");
assert.equal(c.decide({ value: { address: "Round Rock, TX" }, score: 6, source: "receipt" }, { value: { address: "12 Main St, Round Rock, TX" }, score: 6, source: "supplier_invoice" }), "write", "a street address replaces its city");
const month = { start_date: "2026-06-01", start_year: 2026, start_precision: "month" }, day = { start_date: "2026-06-12", start_year: 2026, start_precision: "day" };
assert.equal(c.decide({ value: month, score: 6, source: "spreadsheet" }, { value: day, score: 6, source: "receipt" }), "write", "an exact date replaces its month");
assert.equal(c.decide({ value: day, score: 6, source: "receipt" }, { value: month, score: 6, source: "spreadsheet" }), "disagree", "never the other way");
assert.equal(c.decide({ value: month, score: 6, source: "spreadsheet" }, { value: { ...day, start_date: "2026-07-12" }, score: 6, source: "receipt" }), "disagree", "a day outside the stored month is a different value");
// Rule 3b (BuildPath): a source may replace its own earlier value at the same score, never a higher one.
assert.equal(c.decide({ value: v("Austin"), score: 1, source: "ai_draft" }, { value: v("Dallas"), score: 1, source: "ai_draft" }), "write", "an AI redrafting its own draft");
assert.equal(c.decide({ value: v("Austin"), score: 6, source: "quickbooks:inv-12" }, { value: v("Dallas"), score: 6, source: "quickbooks:inv-12" }), "write", "an import re-syncing its own figure");
assert.equal(c.decide({ value: v("Austin"), score: 6, source: "quickbooks:inv-12" }, { value: v("Dallas"), score: 6, source: "quickbooks:inv-13" }), "disagree");
assert.equal(c.decide({ value: v("Austin"), score: 9, source: "team" }, { value: v("Dallas"), score: 9, source: "team" }), "disagree", "never a person's value");
assert.equal(c.decide({ value: v("Austin"), score: 6, source: null }, { value: v("Dallas"), score: 6, source: "" }), "disagree");
// Rule 4: a second independent source agreeing raises 1–3 to 4, never above; the same kind of source does not.
assert.equal(c.decide({ value: v("Austin"), score: 3, source: "email" }, { value: v("Austin"), score: 6, source: "receipt" }), "raise");
assert.equal(c.scoreAfter({ value: v("Austin"), score: 3, source: "email" }, { value: v("Austin"), score: 6, source: "receipt" }, "raise"), 4);
assert.equal(c.scoreAfter({ value: v("Austin"), score: 1, source: "ai_draft" }, { value: v("Austin"), score: 3, source: "call_note" }, "raise"), 4);
assert.equal(c.decide({ value: v("Austin"), score: 3, source: "email" }, { value: v("Austin"), score: 3, source: "email" }), "keep", "two emails are not independent");
assert.equal(c.decide({ value: v("Austin"), score: 5, source: "photo_metadata" }, { value: v("Austin"), score: 6, source: "receipt" }), "keep", "agreement never raises a value above 3");
assert.equal(c.decide({ value: v(" austin "), score: 3, source: "email" }, { value: v("Austin"), score: 6, source: "receipt" }), "raise", "spacing and case do not make a different value");
// Rule 5: a person confirming or editing.
assert.equal(c.humanScore("team"), 9); assert.equal(c.humanScore("client"), 8); assert.equal(c.humanScore("subcontractor"), 8);
assert.equal(c.humanScore("team", true), 10); assert.equal(c.humanScore("client", true), 8, "only the team locks");
// Rule 6: derived facts inherit the lowest input, capped at 4.
assert.equal(c.derivedScore([9, 3]), 3); assert.equal(c.derivedScore([9, 9]), 4, "capped at 4"); assert.equal(c.derivedScore([null, 9]), 3, "an unscored input counts as 3");
// Rule 7: a blank incoming value changes nothing; a blank stored value is always fillable.
assert.equal(c.decide({ value: v("Austin"), score: 9, source: "team" }, { value: v(""), score: 6, source: "receipt" }), "keep");
assert.equal(c.decide({ value: v(""), score: 9, source: "team" }, { value: v("Austin"), score: 1, source: "ai_draft" }), "write");
// Rule 8: Undo restores the previous score.
const before = { s: 3, src: "place_lookup" }; const after = c.nextStored(before, 6, "receipt", "2026-12-01T00:00:00Z");
assert.deepEqual(after.prev, { s: 3, src: "place_lookup" }); assert.deepEqual(c.undoStored(after), { s: 3, src: "place_lookup", prev: null });
assert.equal(c.undoStored(c.nextStored(null, 6, "receipt")), null, "a score that replaced nothing is removed");

// The scale itself: the table in docs/LIFEPATH_CORE_PORT.md, Phase 1.
assert.equal(c.UNSCORED, 3);
for (const [src, score] of Object.entries(c.SOURCE_SCORES)) assert.ok(c.isScore(score), src);
const S = c.SOURCE_SCORES;
assert.deepEqual([S.lock, S.team, S.client, S.subcontractor], [10, 9, 8, 8]);
assert.deepEqual([S.signed_contract, S.permit, S.inspection_report, S.signed_change_order], [7, 7, 7, 7]);
assert.deepEqual([S.supplier_invoice, S.receipt, S.sub_invoice, S.quickbooks, S.spreadsheet], [6, 6, 6, 6, 6]);
assert.deepEqual([S.photo_metadata, S.agreement, S.place_lookup, S.approximate, S.ai_draft], [5, 4, 3, 2, 1]);
for (const [src, score] of Object.entries(S)) if (!["lock", "team", "team_confirm"].includes(src)) assert.ok(score <= 8, `${src}: nothing automatic scores above 8`);

// Legacy mapping, the fallback whenever the new column is missing or null.
assert.equal(c.legacyScore({ locked: true }), 10);
assert.equal(c.legacyScore({ userCorrected: true }), 9);
assert.equal(c.legacyScore({ is_user_confirmed: true, confidence: 0.2 }), 9, "a person's confirmation outranks the old number");
assert.equal(c.legacyScore({ ai_generated: true, confidence: 0.99 }), 1, "an AI draft is 1 until a person confirms it");
assert.equal(c.legacyScore({ confidence: 1 }), 9); assert.equal(c.legacyScore({ confidence: 0.92 }), 6); assert.equal(c.legacyScore({ confidence: 0.75 }), 4);
assert.equal(c.legacyScore({ confidence: 0.5 }), 3); assert.equal(c.legacyScore({ confidence: 0.1 }), 1);
assert.equal(c.legacyScore({ confidence: 1, precision: "month" }), 2, "a date known to the month is approximate");
assert.equal(c.legacyScore({ confidence: 1, precision: "day" }), 9);
assert.equal(c.legacyScore({ status: "candidate" }), 1); assert.equal(c.legacyScore({ status: "confirmed" }), 9);
assert.equal(c.legacyScore({ source: "signed_document" }), 7); assert.equal(c.legacyScore({ source: "instrument" }), 5);
assert.equal(c.legacyScore({}), 3);
assert.equal(c.scoreFromPercent(100), 9); assert.equal(c.scoreFromPercent(98), 7); assert.equal(c.scoreFromPercent(95), 6);
assert.equal(c.scoreFromPercent(90), 5); assert.equal(c.scoreFromPercent(80), 4); assert.equal(c.scoreFromPercent(55), 3);
assert.equal(c.scoreFromPercent(35), 2); assert.equal(c.scoreFromPercent(10), 1);
for (let p = 0; p <= 100; p++) assert.equal(evidenceConfidence(p), c.scoreFromPercent(p), "evidence-policy's copy of the percent table, at " + p);
for (let s = 1; s <= 10; s++) assert.ok(c.percentFromScore(s) >= 0 && c.percentFromScore(s) <= 100);
// scoreFor: the stored score wins; a missing column falls back.
assert.equal(c.scoreFor({ confidence_scores: { city: { s: 6, src: "receipt" } } }, "city"), 6);
assert.equal(c.scoreFor({ confidence: 0.92 }, "title"), 6, "no confidence_scores column at all");
assert.equal(c.scoreFor({ confidence_scores: null, ai_generated: true }, "summary"), 1, "column present but null");
assert.equal(c.scoreFor({ confidence_scores: { city: { s: "x" } } }, "city"), 3, "a malformed score never throws");
assert.equal(c.scoreFor({ confidence_scores: { "*": { s: 6, src: "receipt" } }, date_precision: "week" }, "start"), 2, "a rough date is 2 whatever the record default");
assert.equal(c.linkScore({ confidence_score: 4 }), 4); assert.equal(c.linkScore({ confidence: "0.5" }), 3); assert.equal(c.linkScore({ is_user_confirmed: true }), 9);
assert.equal(c.roughDate({ date_precision: "week" }), true); assert.equal(c.roughDate({ date_precision: "exact" }), false); assert.equal(c.roughDate({ date_precision: "day" }), false);

// The writer wrapper: every write is declared, reads are not, the header names only a known source.
const headers = [];
const builder = (op) => ({ op, setHeader(n, val) { headers.push([op, n, val]); return this; } });
const fake = { from: () => ({ select: () => builder("select"), insert: () => builder("insert"), update: () => builder("update"), upsert: () => builder("upsert"), delete: () => builder("delete") }), rpc: () => builder("rpc"), auth: { getUser: () => "u" } };
const w = asAutomaticWriter(fake, "quickbooks");
w.from("x").select(); w.from("x").insert({}); w.from("x").update({}); w.from("x").upsert({}); w.from("x").delete(); w.rpc("fn");
assert.deepEqual(headers, ["insert", "update", "upsert", "delete", "rpc"].map((op) => [op, WRITER_HEADER, "quickbooks"]));
assert.equal(WRITER_HEADER, "x-buildpath-writer");
assert.equal(w.auth.getUser(), "u", "everything else passes through");
assert.equal(declaredSource(w), "quickbooks"); assert.equal(declaredSource(fake), null);
assert.equal(declaredSource(asAutomaticWriter(w, "ai_draft")), "ai_draft", "wrapping again replaces the source");
assert.deepEqual([...writer.KNOWN_SOURCES].sort(), Object.keys(c.SOURCE_SCORES).sort(), "the writer's source list matches the scale");
assert.equal(writerHeader("inferred", 3), "inferred;3"); assert.equal(writerHeader("undo"), "undo");
assert.throws(() => writerHeader("team_and_more"), /Unknown confidence source/);
assert.doesNotThrow(() => asAutomaticWriter({ from: () => ({ update: () => Promise.resolve({}) }) }, "receipt").from("x").update({}));
assert.equal(typeof globalThis[Symbol.for("buildpath.asAutomaticWriter")], "function", "registered when the writer module loads");

// "Worth checking": 3 or lower, and only stored scores count.
assert.equal(c.worthChecking(3), true); assert.equal(c.worthChecking(4), false);
const info = c.lowStoredFields({ confidence_scores: { "*": { s: 6, src: "receipt" }, city: { s: 3, src: "place_lookup" }, name: { s: 9, src: "team" }, amount: { s: 1, src: "ai_draft" } } });
assert.deepEqual(info, { low: ["city", "amount"], scored: ["city", "name", "amount"], lowDefault: false });
assert.equal(c.fieldWorthChecking(info, "city"), true); assert.equal(c.fieldWorthChecking(info, "name"), false);
assert.equal(c.fieldWorthChecking(info, "country"), false, "falls back to the record default (6)");
assert.equal(c.fieldWorthChecking(info, "city", true), false, "a locked field keeps its lock");
assert.deepEqual(c.lowStoredFields({ name: "x" }), { low: [], scored: [], lowDefault: false });

// The demo verticals' evidence module reads the same scale (the 0–100 EVIDENCE_WEIGHTS table is gone).
assert.equal(evidenceWinner({ source: "user_correction" }, { source: "instrument" }), "keep");
assert.equal(evidenceWinner({ source: "call_note" }, { source: "signed_document" }), "replace");
assert.equal(evidenceWinner({ source: "signed_document" }, { source: "email" }), "keep");
assert.equal(evidenceWinner(null, { source: "inferred" }), "replace");
assert.equal(strengthLabel(strength({ source: "signed_document", dateKind: "exact", status: "confirmed" })).label, "Strong");
assert.equal(strengthLabel(strength({ source: "photo_metadata", dateKind: "exact", status: "confirmed" })).label, "Supporting");
assert.equal(strengthLabel(strength({ source: "signed_document", dateKind: "exact", status: "candidate" })).label, "Weak");
console.log("PASS confidence scale rules 1–8, legacy fallback, the automatic-writer header and the verticals' evidence module.");
