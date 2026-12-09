/**
 * Pure helpers for live interview-question detection used by MeetingsScreen
 * and the Jarvis overlay: duplicate suppression, end-of-question commit
 * timing (sensitivity), and transcription-confidence presentation.
 * Mirrors the backend rules in app/services/interview_intelligence.py.
 */

export type Sensitivity = "low" | "normal" | "high";

export const SENSITIVITY_OPTIONS: Array<{ value: Sensitivity; label: string }> = [
  { value: "low", label: "Low (fewer, longer segments)" },
  { value: "normal", label: "Normal" },
  { value: "high", label: "High (faster detection)" },
];

export function normalizeForDedupe(text: string): string {
  return (text || "")
    .toLowerCase()
    .replace(/[^a-z0-9 ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function tokenSet(text: string): Set<string> {
  return new Set(normalizeForDedupe(text).split(" ").filter(Boolean));
}

export function questionSimilarity(a: string, b: string): number {
  const ta = tokenSet(a);
  const tb = tokenSet(b);
  if (!ta.size || !tb.size) return 0;
  let intersection = 0;
  ta.forEach((t) => {
    if (tb.has(t)) intersection += 1;
  });
  return intersection / (ta.size + tb.size - intersection);
}

/**
 * True when `text` repeats a recently processed question (exact, contained,
 * or near-identical) — browser STT commonly re-sends interim/final versions
 * of the same utterance.
 */
export function isDuplicateQuestion(
  text: string,
  recentTexts: string[],
  threshold = 0.85
): boolean {
  const norm = normalizeForDedupe(text);
  if (!norm) return false;
  for (const recent of recentTexts) {
    const recentNorm = normalizeForDedupe(recent);
    if (!recentNorm) continue;
    if (norm === recentNorm) return true;
    const [shorter, longer] =
      norm.length <= recentNorm.length ? [norm, recentNorm] : [recentNorm, norm];
    if (shorter.length >= 12 && shorter.length / longer.length >= 0.7 && longer.includes(shorter)) {
      return true;
    }
    if (questionSimilarity(norm, recentNorm) >= threshold) return true;
  }
  return false;
}

const BASE_COMMIT_DELAY_MS: Record<Sensitivity, number> = {
  low: 2200,
  normal: 1400,
  high: 800,
};

const MIN_WORDS: Record<Sensitivity, number> = {
  low: 5,
  normal: 4,
  high: 3,
};

/** Minimum words before an interim caption is committed as a question. */
export function minWordsForSensitivity(sensitivity: Sensitivity): number {
  return MIN_WORDS[sensitivity] ?? MIN_WORDS.normal;
}

/**
 * How long to wait after the last interim update before committing the
 * caption as a complete question. Sentence-final punctuation (question
 * mark / full stop) commits sooner; trailing conjunctions/prepositions
 * suggest an unfinished sentence, so wait longer.
 */
export function commitDelayMs(text: string, sensitivity: Sensitivity): number {
  const base = BASE_COMMIT_DELAY_MS[sensitivity] ?? BASE_COMMIT_DELAY_MS.normal;
  const trimmed = (text || "").trim();
  if (/[?.!]["')\]]?\s*$/.test(trimmed)) {
    return Math.max(600, Math.round(base * 0.65));
  }
  const lastWord = trimmed.toLowerCase().split(/\s+/).pop() || "";
  const UNFINISHED = new Set([
    "and", "or", "but", "so", "then", "with", "for", "in", "on", "at", "to",
    "the", "a", "an", "of", "about", "that", "which", "when", "if",
  ]);
  if (UNFINISHED.has(lastWord)) {
    return Math.round(base * 1.4);
  }
  return base;
}

export interface ConfidenceBand {
  percent: number;
  label: "High" | "Medium" | "Low";
}

/** Browser STT reports 0 for interim results; only finals are meaningful. */
export function confidenceBand(confidence: number | null | undefined): ConfidenceBand | null {
  if (confidence === null || confidence === undefined || Number.isNaN(confidence)) return null;
  if (confidence <= 0 || confidence > 1) return null;
  const percent = Math.round(confidence * 100);
  const label: ConfidenceBand["label"] =
    confidence >= 0.8 ? "High" : confidence >= 0.55 ? "Medium" : "Low";
  return { percent, label };
}

export function parseSensitivity(value: string | null | undefined): Sensitivity {
  return value === "low" || value === "high" ? value : "normal";
}
