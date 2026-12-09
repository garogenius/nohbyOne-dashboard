import { describe, expect, it, vi } from "vitest";

import { isSystemAudioSupported, startSystemAudioCapture } from "./systemAudio";

describe("isSystemAudioSupported", () => {
  it("is false without getDisplayMedia (e.g. headless test env)", () => {
    expect(isSystemAudioSupported()).toBe(false);
  });
});

describe("startSystemAudioCapture guards", () => {
  it("rejects with an understandable error when unsupported", async () => {
    await expect(
      startSystemAudioCapture({ callbacks: { onTranscript: vi.fn() } })
    ).rejects.toThrow(/SYSTEM_AUDIO_UNSUPPORTED/);
  });
});
