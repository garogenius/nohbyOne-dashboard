import { useCallback, useEffect, useRef, useState } from "react";
import { Activity, Mic, RefreshCw } from "lucide-react";

import { apiClient } from "../lib/api";
import { confidenceBand } from "../lib/questionDetection";
import {
  isSpeechRecognitionSupported,
  startLocalVoiceRecognition,
  startMicLevelMonitor,
  type VoiceSessionHandle,
} from "../lib/voice";

interface DiagnosticsState {
  permission: string;
  srSupported: boolean;
  devices: MediaDeviceInfo[];
  checking: boolean;
  level: number;
  vadSpeaking: boolean;
  peakLevel: number;
  firstWordsLatencyMs: number | null;
  heardText: string;
  confidence: number | null;
  errors: string[];
  apiLatencyMs: number | null;
  checkedAt: string | null;
}

const INITIAL_STATE: DiagnosticsState = {
  permission: "unknown",
  srSupported: false,
  devices: [],
  checking: false,
  level: 0,
  vadSpeaking: false,
  peakLevel: 0,
  firstWordsLatencyMs: null,
  heardText: "",
  confidence: null,
  errors: [],
  apiLatencyMs: null,
  checkedAt: null,
};

const ERROR_HINTS: Record<string, string> = {
  "not-allowed": "Microphone permission was denied — allow mic access for this site in the browser address bar.",
  "service-not-allowed": "The browser speech service is not allowed here — try Chrome/Edge over HTTPS or localhost.",
  network: "Speech service unreachable — this browser sends recognition audio to its speech servers; check the internet connection.",
  "audio-capture": "No microphone could be captured — connect a mic and check the OS privacy settings.",
  "language-not-supported": "The selected input language is not supported by browser speech — switch to English (US) in voice settings.",
  "start-failed": "Another listener (wake word or meeting) currently holds the single browser recognition session.",
  aborted: "Recognition was aborted (another session started or the tab lost focus).",
  "no-speech": "No speech was detected during the test — speak near the microphone.",
};

/**
 * Voice diagnostics (§1E): permission, devices, live level + VAD, a spoken
 * test phrase measuring time-to-first-words and confidence, and backend
 * reachability latency. Self-contained; runs nothing until asked.
 */
export function VoiceDiagnostics({ language = "en-US" }: { language?: string }) {
  const [diag, setDiag] = useState<DiagnosticsState>(INITIAL_STATE);
  const stopMonitorRef = useRef<(() => void) | null>(null);
  const recognitionRef = useRef<VoiceSessionHandle | null>(null);
  const timeoutRef = useRef<number | null>(null);

  const refreshStatic = useCallback(async () => {
    let permission = "unknown";
    try {
      const status = await navigator.permissions?.query({
        name: "microphone" as PermissionName,
      });
      permission = status.state;
    } catch {
      permission = "unsupported";
    }
    let devices: MediaDeviceInfo[] = [];
    try {
      const all = await navigator.mediaDevices?.enumerateDevices();
      devices = (all || []).filter((d) => d.kind === "audioinput");
    } catch {
      devices = [];
    }
    setDiag((prev) => ({
      ...prev,
      permission,
      srSupported: isSpeechRecognitionSupported(),
      devices,
    }));
  }, []);

  useEffect(() => {
    void refreshStatic();
    return () => {
      stopMonitorRef.current?.();
      recognitionRef.current?.cancel();
      if (timeoutRef.current) window.clearTimeout(timeoutRef.current);
    };
  }, [refreshStatic]);

  const stopCheck = useCallback(() => {
    stopMonitorRef.current?.();
    stopMonitorRef.current = null;
    recognitionRef.current?.cancel();
    recognitionRef.current = null;
    if (timeoutRef.current) window.clearTimeout(timeoutRef.current);
    setDiag((prev) => ({ ...prev, checking: false, vadSpeaking: false, level: 0 }));
  }, []);

  const runCheck = useCallback(async () => {
    stopCheck();
    const startedAt = performance.now();
    setDiag((prev) => ({
      ...INITIAL_STATE,
      srSupported: isSpeechRecognitionSupported(),
      permission: prev.permission,
      devices: prev.devices,
      checking: true,
      errors: [],
    }));

    // Backend reachability latency.
    const apiStarted = performance.now();
    try {
      await apiClient.health();
      setDiag((prev) => ({ ...prev, apiLatencyMs: Math.round(performance.now() - apiStarted) }));
    } catch {
      setDiag((prev) => ({
        ...prev,
        apiLatencyMs: Math.round(performance.now() - apiStarted),
        errors: [...prev.errors, "Backend health check failed — the API may be unreachable."],
      }));
    }

    // Live level + VAD monitor (also prompts for mic permission).
    stopMonitorRef.current = await startMicLevelMonitor(
      () => {},
      12,
      undefined,
      (speaking, level) => {
        setDiag((prev) => ({
          ...prev,
          vadSpeaking: speaking,
          level,
          peakLevel: Math.max(prev.peakLevel, level),
        }));
      }
    );
    await refreshStatic();

    if (!isSpeechRecognitionSupported()) {
      setDiag((prev) => ({
        ...prev,
        checking: false,
        errors: [...prev.errors, "Browser speech recognition is unavailable (use Chrome or Edge)."],
      }));
      return;
    }

    // Spoken test: measure time-to-first-words.
    let firstInterimAt: number | null = null;
    recognitionRef.current = startLocalVoiceRecognition({
      language,
      onInterim: (text, confidence) => {
        if (firstInterimAt === null && text.trim()) {
          firstInterimAt = performance.now();
        }
        setDiag((prev) => ({
          ...prev,
          firstWordsLatencyMs:
            firstInterimAt !== null ? Math.round(firstInterimAt - startedAt) : prev.firstWordsLatencyMs,
          heardText: text.trim() || prev.heardText,
          confidence: confidence > 0 ? confidence : prev.confidence,
        }));
      },
      onFinal: (text, confidence) => {
        setDiag((prev) => ({
          ...prev,
          heardText: text.trim() || prev.heardText,
          confidence: confidence > 0 ? confidence : prev.confidence,
        }));
      },
      onError: (err) => {
        if (err === "aborted" || err === "no-speech") return;
        setDiag((prev) => ({
          ...prev,
          errors: prev.errors.includes(err) ? prev.errors : [...prev.errors, err],
        }));
      },
      onEnd: () => {},
    });

    timeoutRef.current = window.setTimeout(() => {
      stopCheck();
      setDiag((prev) => ({ ...prev, checkedAt: new Date().toLocaleTimeString() }));
    }, 8000);
  }, [language, refreshStatic, stopCheck]);

  const band = confidenceBand(diag.confidence);
  const rows: Array<{ label: string; value: string; tone?: "ok" | "warn" | "bad" }> = [
    {
      label: "Speech recognition (browser)",
      value: diag.srSupported ? "Available" : "Not available — use Chrome/Edge",
      tone: diag.srSupported ? "ok" : "bad",
    },
    {
      label: "Microphone permission",
      value: diag.permission,
      tone: diag.permission === "granted" ? "ok" : diag.permission === "denied" ? "bad" : "warn",
    },
    {
      label: "Microphone devices",
      value:
        diag.devices.length === 0
          ? "None listed yet (run the check to grant access)"
          : diag.devices.map((d) => d.label || "Microphone").join(", "),
    },
    {
      label: "Voice activity (VAD)",
      value: diag.checking
        ? diag.vadSpeaking
          ? "Speech detected"
          : "Listening — speak to test"
        : "Not running",
      tone: diag.vadSpeaking ? "ok" : undefined,
    },
    {
      label: "Peak input level",
      value: diag.peakLevel > 0 ? `${Math.round(diag.peakLevel * 100)}%` : "—",
      tone: diag.peakLevel >= 0.38 ? "ok" : diag.peakLevel > 0 ? "warn" : undefined,
    },
    {
      label: "Time to first words",
      value: diag.firstWordsLatencyMs !== null ? `${diag.firstWordsLatencyMs} ms` : "—",
    },
    {
      label: "Recognition confidence",
      value: band ? `${band.percent}% (${band.label})` : "—",
      tone: band?.label === "High" ? "ok" : band?.label === "Low" ? "warn" : undefined,
    },
    {
      label: "Backend response time",
      value: diag.apiLatencyMs !== null ? `${diag.apiLatencyMs} ms` : "—",
    },
  ];

  return (
    <div className="rounded-xl border border-zinc-200/80 bg-white p-4 dark:border-white/[0.07] dark:bg-[#131926]">
      <div className="flex items-center justify-between gap-2">
        <p className="flex items-center gap-1.5 text-xs font-semibold text-zinc-900 dark:text-white">
          <Activity className="h-3.5 w-3.5 text-sky-500" /> Voice Diagnostics
        </p>
        <button
          type="button"
          onClick={() => (diag.checking ? stopCheck() : void runCheck())}
          className="btn-ivory inline-flex h-7 items-center gap-1.5 rounded-lg px-2.5 text-[11px]"
        >
          {diag.checking ? <RefreshCw className="h-3 w-3 animate-spin" /> : <Mic className="h-3 w-3" />}
          {diag.checking ? "Stop check" : "Run voice check"}
        </button>
      </div>
      <p className="mt-1 text-[11px] leading-relaxed text-zinc-500 dark:text-zinc-400">
        Runs an 8-second live test: microphone level + voice activity, then listens for speech to
        measure recognition latency and confidence. Browser live captions always use the system
        default microphone; the Meetings recorder can target a specific device.
      </p>

      <div className="mt-3 space-y-1.5">
        {rows.map((row) => (
          <div key={row.label} className="flex items-center justify-between gap-3 text-xs">
            <span className="text-zinc-500 dark:text-zinc-400">{row.label}</span>
            <span
              className={
                row.tone === "ok"
                  ? "font-medium text-emerald-600 dark:text-emerald-400"
                  : row.tone === "bad"
                    ? "font-medium text-rose-600 dark:text-rose-400"
                    : row.tone === "warn"
                      ? "font-medium text-amber-600 dark:text-amber-400"
                      : "font-medium text-zinc-800 dark:text-zinc-200"
              }
            >
              {row.value}
            </span>
          </div>
        ))}
      </div>

      <div className="mt-3 h-3 overflow-hidden rounded-full bg-zinc-100 dark:bg-white/5">
        <div
          className={`h-full rounded-full transition-all duration-100 ${
            diag.vadSpeaking ? "bg-emerald-500" : "bg-sky-400"
          }`}
          style={{ width: `${Math.min(100, Math.max(2, diag.level * 100))}%` }}
        />
      </div>

      {diag.heardText && (
        <p className="mt-2 text-xs leading-relaxed text-zinc-700 dark:text-zinc-200">
          Heard: &ldquo;{diag.heardText}&rdquo;
        </p>
      )}
      {diag.errors.length > 0 && (
        <ul className="mt-2 space-y-1 text-[11px] leading-relaxed text-rose-600 dark:text-rose-400">
          {diag.errors.map((err) => (
            <li key={err}>• {ERROR_HINTS[err] || err}</li>
          ))}
        </ul>
      )}
      {diag.checkedAt && !diag.checking && (
        <p className="mt-2 text-[10px] text-zinc-400">Last check completed at {diag.checkedAt}</p>
      )}
    </div>
  );
}
