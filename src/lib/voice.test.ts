import { describe, expect, it } from "vitest";

import { splitSentences } from "./voice";

describe("splitSentences", () => {
  it("splits on sentence boundaries", () => {
    expect(splitSentences("Hello there. How are you? I am fine!")).toEqual([
      "Hello there.",
      "How are you?",
      "I am fine!",
    ]);
  });

  it("keeps a trailing fragment without punctuation", () => {
    expect(splitSentences("First sentence. And a fragment")).toEqual([
      "First sentence.",
      "And a fragment",
    ]);
  });

  it("keeps decimals inside a sentence together", () => {
    const parts = splitSentences("Version 3.12 is installed. It works well.");
    expect(parts[0]).toContain("Version 3.12 is installed.");
  });

  it("falls back to the whole text when nothing matches", () => {
    expect(splitSentences("Hello")).toEqual(["Hello"]);
    expect(splitSentences("")).toEqual([""]);
  });
});
