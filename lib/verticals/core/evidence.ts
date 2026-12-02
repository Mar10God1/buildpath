import { HUMAN_ONLY, SOURCE_SCORES, UNSCORED, WORTH_CHECKING, worthChecking, type ConfidenceScore, type ScoreSource } from "../../core/confidence-scale";
import type { DateKind, Evidence, EvidenceSource } from "./types";

/**
 * The demo verticals' sources on the shared 10-point confidence scale (lib/core/confidence-scale.ts). A signed
 * document outranks a remembered phone call; a person's own entry or correction outranks everything automatic.
 */
const SCALE_SOURCE: Record<EvidenceSource, ScoreSource> = {
  user_correction: "team_confirm",
  user: "team",
  signed_document: "signed_document",
  carrier_record: "carrier_record",
  document: "document",
  instrument: "instrument",
  photo_metadata: "photo_metadata",
  email: "email",
  text_message: "text_message",
  call_note: "call_note",
  voice_note: "voice_note",
  inferred: "inferred",
};

export const SOURCE_LABELS: Record<EvidenceSource, string> = {
  user_correction: "Corrected by a person",
  instrument: "Meter / instrument",
  signed_document: "Signed document",
  carrier_record: "Carrier record",
  document: "Document",
  photo_metadata: "Photo timestamp",
  email: "Email",
  text_message: "Text message",
  call_note: "Call note",
  voice_note: "Voice note",
  user: "Entered by hand",
  inferred: "Inferred",
};

export const DATE_KIND_LABELS: Record<DateKind, string> = {
  exact: "Exact",
  approximate: "Approx.",
  inferred: "Inferred",
  unknown: "Date unknown",
};

/** A source's score on the 1–10 scale. */
export function evidenceScore(source: EvidenceSource): ConfidenceScore {
  return SOURCE_SCORES[SCALE_SOURCE[source]] ?? UNSCORED;
}

/**
 * Strength of a record for a dispute, 1–10: the source's score, held down by a soft date, and never above
 * "worth checking" (3) until a person has confirmed it.
 */
export function strength(e: Pick<Evidence, "source" | "dateKind" | "status">): ConfidenceScore {
  const dateCap = { exact: 10, approximate: 6, inferred: 4, unknown: 4 }[e.dateKind];
  const statusCap = e.status === "confirmed" ? 10 : WORTH_CHECKING;
  return Math.min(evidenceScore(e.source), dateCap, statusCap) as ConfidenceScore;
}

export function strengthLabel(score: number) {
  if (score >= 7) return { label: "Strong", tone: "good" as const };
  if (!worthChecking(score as ConfidenceScore)) return { label: "Supporting", tone: "ok" as const };
  return { label: "Weak", tone: "weak" as const };
}

/**
 * The scale's gate (rules 1 and 2): a higher score may replace a value, ties keep the existing one, and a
 * person's entry (9 or 10) is never overwritten by anything automatic.
 */
export function evidenceWinner(current: { source: EvidenceSource } | null, incoming: { source: EvidenceSource }) {
  if (!current) return "replace" as const;
  const stored = evidenceScore(current.source);
  if (stored >= HUMAN_ONLY) return "keep" as const;
  return evidenceScore(incoming.source) > stored ? ("replace" as const) : ("keep" as const);
}

/** Evidence that should never appear as fact until reviewed. */
export function needsReview(e: Evidence) {
  return e.status === "candidate";
}

export function uid(prefix = "id") {
  return `${prefix}_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36).slice(-4)}`;
}

export const dayKey = (iso: string) => iso.slice(0, 10);

/** Current local time as a floating timestamp, matching how captures are stored. */
export function nowLocal(at: Date = new Date()) {
  const n = at;
  const pad = (x: number) => String(x).padStart(2, "0");
  return `${n.getFullYear()}-${pad(n.getMonth() + 1)}-${pad(n.getDate())}T${pad(n.getHours())}:${pad(n.getMinutes())}:${pad(n.getSeconds())}`;
}
export const todayLocal = () => nowLocal().slice(0, 10);
