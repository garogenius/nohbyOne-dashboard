import { describe, expect, it } from "vitest";

import {
  commitDelayMs,
  confidenceBand,
  isDuplicateQuestion,
  minWordsForSensitivity,
  normalizeForDedupe,
  parseSensitivity,
  questionSimilarity,
} from "./questionDetection";

describe("normalizeForDedupe", () => {
  it("lowercases, strips punctuation and collapses whitespace", () => {
    expect(normalizeForDedupe("How do you handle DATABASE performance?!")).toBe(
      "how do you handle database performance"
    );
  });
});

describe("isDuplicateQuestion", () => {
  const recent = ["How do you handle database performance in PostgreSQL?"];

  it("catches exact repeats", () => {
    expect(isDuplicateQuestion("how do you handle database performance in postgresql", recent)).toBe(
      true
    );
  });

  it("catches contained interim re-sends", () => {
    expect(
      isDuplicateQuestion("How do you handle database performance in PostgreSQL?", [
        "How do you handle database performance in PostgreSQL on large tables?",
      ])
    ).toBe(true);
  });

  it("does not flag a different question", () => {
    expect(isDuplicateQuestion("What is your salary expectation?", recent)).toBe(false);
  });
});

describe("questionSimilarity", () => {
  it("is 1 for identical token sets", () => {
    expect(questionSimilarity("docker for deployment", "docker for deployment")).toBe(1);
  });
});

describe("commitDelayMs", () => {
  it("commits faster after a question mark", () => {
    const withMark = commitDelayMs("How do you use Docker?", "normal");
    const without = commitDelayMs("How do you use Docker", "normal");
    expect(withMark).toBeLessThan(without);
  });

  it("waits longer on unfinished endings", () => {
    const unfinished = commitDelayMs("Tell me about your experience with", "normal");
    const complete = commitDelayMs("Tell me about your experience", "normal");
    expect(unfinished).toBeGreaterThan(complete);
  });

  it("high sensitivity is faster than low", () => {
    expect(commitDelayMs("Explain your architecture", "high")).toBeLessThan(
      commitDelayMs("Explain your architecture", "low")
    );
  });
});

describe("minWordsForSensitivity + parseSensitivity", () => {
  it("orders low > normal > high", () => {
    expect(minWordsForSensitivity("low")).toBeGreaterThan(minWordsForSensitivity("normal"));
    expect(minWordsForSensitivity("normal")).toBeGreaterThan(minWordsForSensitivity("high"));
  });

  it("falls back to normal for unknown values", () => {
    expect(parseSensitivity("bogus")).toBe("normal");
    expect(parseSensitivity("high")).toBe("high");
    expect(parseSensitivity(null)).toBe("normal");
  });
});

describe("confidenceBand", () => {
  it("bands final-result confidence", () => {
    expect(confidenceBand(0.92)).toEqual({ percent: 92, label: "High" });
    expect(confidenceBand(0.7)?.label).toBe("Medium");
    expect(confidenceBand(0.3)?.label).toBe("Low");
  });

  it("returns null for interim/unknown confidence", () => {
    expect(confidenceBand(0)).toBeNull();
    expect(confidenceBand(undefined)).toBeNull();
    expect(confidenceBand(1.5)).toBeNull();
  });
});
