import { apiClient } from "./api";

/**
 * Optional system/tab audio capture for interview support.
 *
 * Uses getDisplayMedia so the user explicitly picks a tab, window or screen
 * and (in Chrome) grants its audio. Captured audio is recorded in short
 * standalone segments and sent chunk-by-chunk to the existing Whisper
 * transcription backend — transcription is continuous while capturing and
 * never needs the whole session to be recorded first.
 *
 * Platform honesty: this captures only the chosen tab/window/screen audio
 * the user shares. Chrome on desktop supports tab audio; window/screen
 * audio depends on the OS and browser. Firefox has limited support and
 * Safari does not expose tab audio this way. Nothing here captures audio
 * silently or beyond the explicitly shared source.
 */

export type SystemAudioChunkMs = 3000 | 5000 | 8000;

export interface SystemAudioHandle {
  stop: () => void;
}

export interface SystemAudioCallbacks {
  onTranscript: (text: string, meta: { provider?: string; requiresLocalEngine: boolean }) => void;
  onLevel?: (level: number, speaking: boolean) => void;
  onStatus?: (status: string) => void;
  onError?: (message: string) => void;
}

export function isSystemAudioSupported(): boolean {
  return (
    typeof navigator !== "undefined" &&
    typeof navigator.mediaDevices?.getDisplayMedia === "function"
  );
}

const MIME_CANDIDATES = [
  "audio/webm;codecs=opus",
  "audio/webm",
  "audio/mp4",
  "audio/ogg;codecs=opus",
];

function pickMimeType(): string | undefined {
  if (typeof MediaRecorder === "undefined") return undefined;
  return MIME_CANDIDATES.find((m) => MediaRecorder.isTypeSupported(m));
}

const SILENCE_PEAK_THRESHOLD = 0.02;

export async function startSystemAudioCapture(options: {
  chunkMs?: SystemAudioChunkMs;
  language?: string;
  callbacks: SystemAudioCallbacks;
}): Promise<SystemAudioHandle> {
  const { callbacks } = options;
  const chunkMs = options.chunkMs ?? 5000;

  if (!isSystemAudioSupported()) {
    throw new Error(
      "SYSTEM_AUDIO_UNSUPPORTED: This browser does not support shared tab/window audio capture. Use Chrome or Edge on desktop."
    );
  }
  if (typeof MediaRecorder === "undefined") {
    throw new Error("SYSTEM_AUDIO_UNSUPPORTED: MediaRecorder is unavailable in this browser.");
  }

  let displayStream: MediaStream;
  try {
    displayStream = await navigator.mediaDevices.getDisplayMedia({
      video: true,
      audio: {
        echoCancellation: false,
        noiseSuppression: false,
        autoGainControl: false,
      },
    });
  } catch (err) {
    const name = err instanceof DOMException ? err.name : "";
    if (name === "NotAllowedError" || name === "AbortError") {
      throw new Error(
        "SYSTEM_AUDIO_CANCELLED: Sharing was cancelled or denied. Choose a tab/window and allow its audio to capture interview sound."
      );
    }
    throw new Error(
      `SYSTEM_AUDIO_ERROR: Could not start screen/tab capture (${err instanceof Error ? err.message : "unknown error"}).`
    );
  }

  const audioTracks = displayStream.getAudioTracks();
  if (audioTracks.length === 0) {
    displayStream.getTracks().forEach((t) => t.stop());
    throw new Error(
      "NO_AUDIO_TRACK: The shared source provided no audio track. In Chrome, pick a specific tab and enable 'Share tab audio', or share a window that is playing sound."
    );
  }

  // Video is only needed to satisfy the picker; release it immediately.
  displayStream.getVideoTracks().forEach((t) => t.stop());
  const stream = new MediaStream(audioTracks);

  let stopped = false;
  let cleanedUp = false;
  let recorder: MediaRecorder | null = null;
  let stopTimer: number | null = null;
  let rafId = 0;
  let peakSinceSegment = 0;
  let sendChain: Promise<void> = Promise.resolve();
  let engineMissingNotified = false;

  // --- Level meter + silence tracking -----------------------------------
  const AudioCtxCtor =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const audioCtx = new AudioCtxCtor();
  const sourceNode = audioCtx.createMediaStreamSource(stream);
  const analyser = audioCtx.createAnalyser();
  analyser.fftSize = 512;
  sourceNode.connect(analyser);
  const timeData = new Uint8Array(analyser.fftSize);

  const measureLoop = () => {
    if (stopped) return;
    analyser.getByteTimeDomainData(timeData);
    let sumSq = 0;
    for (let i = 0; i < timeData.length; i++) {
      const v = (timeData[i] - 128) / 128;
      sumSq += v * v;
    }
    const level = Math.min(1, Math.sqrt(sumSq / timeData.length) * 3.2);
    if (level > peakSinceSegment) peakSinceSegment = level;
    callbacks.onLevel?.(level, level > 0.04);
    rafId = window.requestAnimationFrame(measureLoop);
  };
  measureLoop();

  const cleanup = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    if (rafId) window.cancelAnimationFrame(rafId);
    if (stopTimer) window.clearTimeout(stopTimer);
    stream.getTracks().forEach((t) => t.stop());
    audioCtx.close().catch(() => {});
  };

  const handleEnded = () => {
    if (stopped) return;
    stopped = true;
    callbacks.onStatus?.("Shared audio ended — capture stopped.");
    callbacks.onError?.("Shared audio ended (the tab/window was closed or sharing stopped).");
    try {
      recorder?.stop();
    } catch {
      // Recorder may already be inactive.
    }
    cleanup();
  };
  audioTracks.forEach((track) => track.addEventListener("ended", handleEnded));

  // --- Chunked recording -> Whisper -------------------------------------
  const sendSegment = (blob: Blob) => {
    if (blob.size < 800) return;
    if (peakSinceSegment < SILENCE_PEAK_THRESHOLD) {
      callbacks.onStatus?.("Silent segment skipped.");
      return;
    }
    peakSinceSegment = 0;
    const file = new File([blob], `tab-audio-${Date.now()}.webm`, {
      type: blob.type || "audio/webm",
    });
    sendChain = sendChain.then(async () => {
      if (stopped && cleanedUp) return;
      try {
        const res = await apiClient.transcribeAudio({
          file,
          filename: file.name,
          language: options.language,
        });
        const transcription = res.data.transcription as unknown as {
          text?: string;
          provider?: string;
          requiresLocalEngine?: boolean;
        };
        const text = (transcription.text || "").trim();
        if (transcription.requiresLocalEngine && !engineMissingNotified) {
          engineMissingNotified = true;
          callbacks.onStatus?.(
            "No Whisper transcription engine is configured — connect an OpenAI-compatible provider key (Settings → AI Chat Engine) to transcribe shared audio."
          );
        }
        if (text) {
          callbacks.onTranscript(text, {
            provider: transcription.provider,
            requiresLocalEngine: Boolean(transcription.requiresLocalEngine),
          });
        }
      } catch (err) {
        callbacks.onError?.(
          err instanceof Error
            ? `Transcription failed: ${err.message}`
            : "Transcription failed for a shared-audio segment."
        );
      }
    });
  };

  const mimeType = pickMimeType();
  const recordSegment = () => {
    if (stopped) return;
    const chunks: BlobPart[] = [];
    recorder = mimeType
      ? new MediaRecorder(stream, { mimeType })
      : new MediaRecorder(stream);
    recorder.ondataavailable = (event) => {
      if (event.data && event.data.size > 0) chunks.push(event.data);
    };
    recorder.onerror = () => {
      callbacks.onError?.("Audio recorder error during shared-audio capture.");
    };
    recorder.onstop = () => {
      const blob = new Blob(chunks, { type: recorder?.mimeType || mimeType || "audio/webm" });
      sendSegment(blob);
      if (!stopped) recordSegment();
    };
    try {
      recorder.start(250);
    } catch (err) {
      callbacks.onError?.(
        `Could not start the audio recorder: ${err instanceof Error ? err.message : "unknown error"}`
      );
      handleEnded();
      return;
    }
    stopTimer = window.setTimeout(() => {
      try {
        recorder?.stop();
      } catch {
        // Already stopped.
      }
    }, chunkMs);
  };

  callbacks.onStatus?.("Capturing shared tab/window audio…");
  recordSegment();

  return {
    stop: () => {
      if (stopped) return;
      stopped = true;
      if (stopTimer) window.clearTimeout(stopTimer);
      try {
        recorder?.stop(); // triggers onstop -> final segment is sent
      } catch {
        // Already stopped.
      }
      // Give the final segment a moment to send, then release the source.
      void sendChain.finally(() => {
        cleanup();
        callbacks.onStatus?.("Shared audio capture stopped.");
      });
    },
  };
}
