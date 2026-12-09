import { useCallback, useEffect, useRef, useState } from "react";
import {
  Calendar,
  CheckCircle2,
  ChevronDown,
  Copy,
  Download,
  FileText,
  GripHorizontal,
  Headphones,
  Loader2,
  Maximize2,
  Mic,
  MicOff,
  Minimize2,
  Monitor,
  PanelLeftClose,
  PanelLeftOpen,
  PictureInPicture2,
  Play,
  Plus,
  Radio,
  RefreshCw,
  RotateCw,
  Save,
  Send,
  Shield,
  Square,
  Trash2,
  X,
} from "lucide-react";

import { ApiError, apiClient } from "../lib/api";
import { cleanDisplayText, cleanFirstPersonAnswer } from "../lib/formatText";
import {
  SENSITIVITY_OPTIONS,
  commitDelayMs,
  confidenceBand,
  minWordsForSensitivity,
  normalizeForDedupe,
  parseSensitivity,
  type Sensitivity,
} from "../lib/questionDetection";
import {
  isSpeechRecognitionSupported,
  startLocalVoiceRecognition,
  startMicLevelMonitor,
  type VoiceSessionHandle,
} from "../lib/voice";
import {
  isSystemAudioSupported,
  startSystemAudioCapture,
  type SystemAudioChunkMs,
  type SystemAudioHandle,
} from "../lib/systemAudio";
import { useAppStore } from "../store/useAppStore";
import type {
  InterviewCoachConfig,
  MeetingAnalytics,
  MeetingItem,
  MeetingTranscriptItem,
} from "../types/api";

interface ScheduledCalendarMeeting {
  id: string;
  title: string;
  scheduledAt: string;
  meetingUrl: string;
  provider: "Google Calendar" | "iCloud Calendar" | "Outlook Calendar";
  autoJoinAndRecord: boolean;
  notified?: boolean;
  autoStarted?: boolean;
}

interface SavedAudioClip {
  id: string;
  meetingId: string;
  title: string;
  url: string;
  mimeType: string;
  durationSec: number;
  createdAt: string;
  kind: "live_recording" | "neural_brief" | "video_recording";
}

const CALENDAR_STORAGE_KEY = "nohbyone.meetings.calendarSchedule";
const NOTES_STORAGE_KEY = "nohbyone.meetings.savedNotes";

async function syncNativeStealthMode(enabled: boolean): Promise<boolean> {
  if (typeof window !== "undefined" && window.__TAURI__?.core?.invoke) {
    try {
      await window.__TAURI__.core.invoke<boolean>("set_stealth_mode", { enabled });
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

const WAVE_BARS = [
  8, 14, 10, 18, 12, 16, 8, 20, 13, 15, 10, 18, 11, 15, 9, 17, 12, 16, 10, 19, 12, 14, 9, 16,
];

function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

export function MeetingsScreen() {
  const { user, currentDeviceId, voiceSettings, setRoute, showToast } = useAppStore();

  const [meetings, setMeetings] = useState<MeetingItem[]>([]);
  const [selected, setSelected] = useState<MeetingItem | null>(null);
  const [loading, setLoading] = useState(true);
  const [starting, setStarting] = useState(false);
  const [leftSidebarOpen, setLeftSidebarOpen] = useState(true);
  const [showNewSessionForm, setShowNewSessionForm] = useState(false);
  const [actionsMenuOpen, setActionsMenuOpen] = useState(false);

  const [title, setTitle] = useState("");
  const [meetingType, setMeetingType] = useState<"interview" | "meeting" | "standup" | "client_call">("interview");

  // Stealth Card Modal: ONLY displays when explicitly enabled by the user (false by default)
  const [showStealthCard, setShowStealthCard] = useState(false);
  const [stealthCardMinimized, setStealthCardMinimized] = useState(false);
  const [externalStealthActive, setExternalStealthActive] = useState(false);
  const stealthPopupRef = useRef<Window | null>(null);

  // Free 360-degree position & size state for the Stealth Card modal
  const [cardPos, setCardPos] = useState<{ x: number; y: number }>(() => {
    if (typeof window === "undefined") return { x: 260, y: 140 };
    return {
      x: Math.max(24, Math.round((window.innerWidth - 620) / 2)),
      y: Math.max(60, Math.round(window.innerHeight - 380)),
    };
  });
  const [cardSize, setCardSize] = useState<{ width: number; height: number }>({
    width: 620,
    height: 320,
  });
  const dragOriginRef = useRef<{
    startX: number;
    startY: number;
    origX: number;
    origY: number;
  } | null>(null);
  const resizeOriginRef = useRef<{
    startX: number;
    startY: number;
    origW: number;
    origH: number;
  } | null>(null);

  const [activeTab, setActiveTab] = useState<
    "transcript" | "notes" | "audio" | "calendar" | "analytics"
  >("transcript");
  const [analyticsData, setAnalyticsData] = useState<MeetingAnalytics | null>(null);
  const [analyticsDays, setAnalyticsDays] = useState(30);
  const [analyticsLoading, setAnalyticsLoading] = useState(false);
  const [isListening, setIsListening] = useState<boolean>(() => {
    if (typeof window !== "undefined") {
      return sessionStorage.getItem("nohbyone.meetingMicOn") === "true";
    }
    return false;
  });
  const [liveCaption, setLiveCaption] = useState("");
  const [manualInput, setManualInput] = useState("");
  const [pushingTasks, setPushingTasks] = useState(false);

  // Live question-detection controls: sensitivity, STT confidence, answer
  // generation state, audio input device, and interview-coach personality.
  const [sensitivity, setSensitivity] = useState<Sensitivity>(() =>
    parseSensitivity(localStorage.getItem("nohbyone.meetingSensitivity"))
  );
  const [sttConfidence, setSttConfidence] = useState<number | null>(null);
  const [isGeneratingAnswer, setIsGeneratingAnswer] = useState(false);
  const [regeneratingSegmentId, setRegeneratingSegmentId] = useState<string | null>(null);
  const [audioDevices, setAudioDevices] = useState<MediaDeviceInfo[]>([]);
  const [selectedAudioDeviceId, setSelectedAudioDeviceId] = useState<string>(
    () => localStorage.getItem("nohbyone.meetingMicDevice") || ""
  );
  const [isMicTesting, setIsMicTesting] = useState(false);
  const [isSystemCapturing, setIsSystemCapturing] = useState(false);
  const [systemChunkMs, setSystemChunkMs] = useState<SystemAudioChunkMs>(5000);
  const [systemLevel, setSystemLevel] = useState(0);
  const [systemAudioStatus, setSystemAudioStatus] = useState(
    "Shared tab/window audio is off."
  );
  const [coachConfig, setCoachConfig] = useState<InterviewCoachConfig>(() => {
    const stored = (() => {
      try {
        return JSON.parse(localStorage.getItem("nohbyone.interviewCoach") || "null");
      } catch {
        return null;
      }
    })() as Partial<InterviewCoachConfig> | null;
    const fromProfile = (
      user?.profile?.professionalProfile?.interviewCoach ?? null
    ) as Partial<InterviewCoachConfig> | null;
    const merged = { ...(stored || {}), ...(fromProfile || {}) };
    return {
      personality: typeof merged.personality === "string" ? merged.personality : "natural",
      complexity: typeof merged.complexity === "string" ? merged.complexity : "senior",
      answerLength: typeof merged.answerLength === "string" ? merged.answerLength : "auto",
    };
  });

  // Meeting Notes & Document Generator
  const [notesByMeeting, setNotesByMeeting] = useState<Record<string, string>>(() => {
    try {
      return JSON.parse(localStorage.getItem(NOTES_STORAGE_KEY) || "{}");
    } catch {
      return {};
    }
  });
  const [savingNotes, setSavingNotes] = useState(false);
  const [generatingDoc, setGeneratingDoc] = useState(false);
  const [generatedDocText, setGeneratedDocText] = useState<string | null>(null);
  const [generatedDocFilename, setGeneratedDocFilename] = useState<string>("");

  // Live Audio Recording & Neural Audio Export
  const [isRecordingAudio, setIsRecordingAudio] = useState(false);
  const [recordingSeconds, setRecordingSeconds] = useState(0);
  const [savedAudioClips, setSavedAudioClips] = useState<SavedAudioClip[]>([]);
  const [convertingAudio, setConvertingAudio] = useState(false);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const recordedChunksRef = useRef<BlobPart[]>([]);
  const recordingTimerRef = useRef<number | null>(null);

  // Calendar Sync & Auto-Join
  const [calendarConnected, setCalendarConnected] = useState<boolean>(() => {
    return localStorage.getItem("nohbyone.meetings.calendarConnected") === "true";
  });
  const [calendarProvider, setCalendarProvider] = useState<
    "Google Calendar" | "iCloud Calendar" | "Outlook Calendar"
  >("Google Calendar");
  const [scheduledMeetings, setScheduledMeetings] = useState<ScheduledCalendarMeeting[]>(() => {
    try {
      return JSON.parse(localStorage.getItem(CALENDAR_STORAGE_KEY) || "[]");
    } catch {
      return [];
    }
  });
  const [calTitle, setCalTitle] = useState("");
  const [calDateTime, setCalDateTime] = useState(() => {
    const d = new Date(Date.now() + 3600 * 1000);
    return d.toISOString().slice(0, 16);
  });
  const [calUrl, setCalUrl] = useState("");
  const [calAutoJoin, setCalAutoJoin] = useState(true);

  const [waveLevels, setWaveLevels] = useState<number[]>(() => WAVE_BARS.map(() => 0.16));
  const [recordingMode, setRecordingMode] = useState<"screen" | "audio">("screen");
  const [syncingCalendar, setSyncingCalendar] = useState<boolean>(false);

  const voiceHandleRef = useRef<VoiceSessionHandle | null>(null);
  const stopMonitorRef = useRef<(() => void) | null>(null);
  const isListeningRef = useRef(false);
  const interimCommitTimerRef = useRef<number | null>(null);
  const restartTimerRef = useRef<number | null>(null);
  const lastSentFinalRef = useRef<string>("");
  const listeningErrorToastAtRef = useRef(0);
  const processedQuestionsRef = useRef<string[]>([]);
  const testMicStopRef = useRef<(() => void) | null>(null);
  const systemHandleRef = useRef<SystemAudioHandle | null>(null);
  const systemCapturingRef = useRef(false);

  const currentNotes = selected ? notesByMeeting[selected.id] ?? selected.summary ?? "" : "";

  const updateCurrentNotes = (val: string) => {
    if (!selected) return;
    setNotesByMeeting((prev) => {
      const next = { ...prev, [selected.id]: val };
      localStorage.setItem(NOTES_STORAGE_KEY, JSON.stringify(next));
      return next;
    });
  };

  // --- Audio input devices: enumerate, select, handle hot-unplug ----------
  const refreshAudioDevices = useCallback(async () => {
    if (typeof navigator === "undefined" || !navigator.mediaDevices?.enumerateDevices) return;
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      setAudioDevices(devices.filter((d) => d.kind === "audioinput"));
    } catch {
      // Device enumeration needs mic permission in some browsers; the list
      // refreshes again automatically once listening starts.
    }
  }, []);

  useEffect(() => {
    void refreshAudioDevices();
    const onDeviceChange = () => {
      void refreshAudioDevices().then(() => {
        // If the selected mic disappeared, fall back to the system default
        // instead of failing every capture with an exact-device constraint.
        navigator.mediaDevices
          ?.enumerateDevices()
          .then((devices) => {
            const ids = devices.filter((d) => d.kind === "audioinput").map((d) => d.deviceId);
            if (selectedAudioDeviceId && !ids.includes(selectedAudioDeviceId)) {
              setSelectedAudioDeviceId("");
              localStorage.removeItem("nohbyone.meetingMicDevice");
              showToast("info", "Selected microphone was disconnected — using the system default mic.");
            }
          })
          .catch(() => null);
      });
    };
    navigator.mediaDevices?.addEventListener?.("devicechange", onDeviceChange);
    return () => navigator.mediaDevices?.removeEventListener?.("devicechange", onDeviceChange);
  }, [refreshAudioDevices, selectedAudioDeviceId, showToast]);

  useEffect(() => {
    void refreshAudioDevices();
  }, [isListening, refreshAudioDevices]);

  const handleSelectSensitivity = (value: Sensitivity) => {
    setSensitivity(value);
    localStorage.setItem("nohbyone.meetingSensitivity", value);
  };

  const handleSelectAudioDevice = (deviceId: string) => {
    setSelectedAudioDeviceId(deviceId);
    if (deviceId) localStorage.setItem("nohbyone.meetingMicDevice", deviceId);
    else localStorage.removeItem("nohbyone.meetingMicDevice");
  };

  const handleCoachConfigChange = (patch: Partial<InterviewCoachConfig>) => {
    const next = { ...coachConfig, ...patch };
    setCoachConfig(next);
    localStorage.setItem("nohbyone.interviewCoach", JSON.stringify(next));
    apiClient.updateInterviewCoachConfig(next).catch(() => {
      showToast("info", "Coach style saved on this device; could not sync it to your account.");
    });
  };

  const handleTestMic = useCallback(async () => {
    if (testMicStopRef.current) {
      testMicStopRef.current();
      testMicStopRef.current = null;
      setIsMicTesting(false);
      setWaveLevels(WAVE_BARS.map(() => 0.16));
      return;
    }
    const stop = await startMicLevelMonitor(
      (levels) => setWaveLevels(levels),
      WAVE_BARS.length,
      selectedAudioDeviceId || undefined
    );
    testMicStopRef.current = stop;
    setIsMicTesting(true);
    showToast("info", "Mic test running — speak and watch the level bars. Click Test Mic again to stop.");
    window.setTimeout(() => {
      if (testMicStopRef.current === stop) {
        stop();
        testMicStopRef.current = null;
        setIsMicTesting(false);
      }
    }, 8000);
  }, [selectedAudioDeviceId, showToast]);

  const stopSystemAudio = useCallback(() => {
    systemHandleRef.current?.stop();
    systemHandleRef.current = null;
    systemCapturingRef.current = false;
    setIsSystemCapturing(false);
    setSystemLevel(0);
  }, []);

  const stopAudioCapture = useCallback((clearPersistence = true) => {
    isListeningRef.current = false;
    setIsListening(false);
    if (clearPersistence && typeof window !== "undefined") {
      sessionStorage.setItem("nohbyone.meetingMicOn", "false");
    }
    if (interimCommitTimerRef.current) {
      window.clearTimeout(interimCommitTimerRef.current);
      interimCommitTimerRef.current = null;
    }
    if (restartTimerRef.current) {
      window.clearTimeout(restartTimerRef.current);
      restartTimerRef.current = null;
    }
    voiceHandleRef.current?.cancel();
    voiceHandleRef.current = null;
    stopMonitorRef.current?.();
    stopMonitorRef.current = null;
    setWaveLevels(WAVE_BARS.map(() => 0.16));
    setLiveCaption("");
    setSttConfidence(null);
    testMicStopRef.current?.();
    testMicStopRef.current = null;
    setIsMicTesting(false);
    systemHandleRef.current?.stop();
    systemHandleRef.current = null;
    systemCapturingRef.current = false;
    setIsSystemCapturing(false);
    window.dispatchEvent(new CustomEvent("nohby-manual-mic", { detail: { active: false } }));
  }, []);

  const stopLiveRecording = useCallback(() => {
    if (recordingTimerRef.current) {
      window.clearInterval(recordingTimerRef.current);
      recordingTimerRef.current = null;
    }
    if (mediaRecorderRef.current && mediaRecorderRef.current.state !== "inactive") {
      try {
        mediaRecorderRef.current.stop();
      } catch {
        // Ignore
      }
    }
    setIsRecordingAudio(false);
  }, []);

  const startLiveRecording = useCallback(
    async (meetingObj: MeetingItem) => {
      if (isRecordingAudio || typeof navigator === "undefined" || !navigator.mediaDevices) {
        return;
      }
      try {
        let stream: MediaStream;
        let isVideo = false;
        const micAudioConstraint: MediaTrackConstraints | boolean = selectedAudioDeviceId
          ? { deviceId: { exact: selectedAudioDeviceId } }
          : true;

        if (recordingMode === "screen" && navigator.mediaDevices.getDisplayMedia) {
          try {
            const displayStream = await navigator.mediaDevices.getDisplayMedia({
              video: { displaySurface: "browser" },
              audio: true,
            });
            isVideo = true;

            // Try mixing microphone audio with display audio
            try {
              const micStream = await navigator.mediaDevices.getUserMedia({
                audio: micAudioConstraint,
              });
              const audioCtx = new (window.AudioContext || (window as any).webkitAudioContext)();
              const dest = audioCtx.createMediaStreamDestination();
              if (displayStream.getAudioTracks().length > 0) {
                const sysSource = audioCtx.createMediaStreamSource(displayStream);
                sysSource.connect(dest);
              }
              if (micStream.getAudioTracks().length > 0) {
                const micSource = audioCtx.createMediaStreamSource(micStream);
                micSource.connect(dest);
              }
              stream = new MediaStream([
                ...displayStream.getVideoTracks(),
                ...dest.stream.getAudioTracks(),
              ]);
            } catch {
              stream = displayStream;
            }
          } catch {
            // User cancelled screen picker, fall back to mic
            stream = await navigator.mediaDevices.getUserMedia({ audio: micAudioConstraint });
          }
        } else {
          stream = await navigator.mediaDevices.getUserMedia({ audio: micAudioConstraint });
        }

        recordedChunksRef.current = [];
        const preferredMime = isVideo
          ? (MediaRecorder.isTypeSupported("video/webm;codecs=vp9")
              ? "video/webm;codecs=vp9"
              : "video/webm")
          : "audio/webm";

        const recorder = new MediaRecorder(
          stream,
          MediaRecorder.isTypeSupported(preferredMime) ? { mimeType: preferredMime } : undefined
        );
        mediaRecorderRef.current = recorder;
        const startedTime = Date.now();
        setRecordingSeconds(0);
        setIsRecordingAudio(true);

        recordingTimerRef.current = window.setInterval(() => {
          setRecordingSeconds(Math.floor((Date.now() - startedTime) / 1000));
        }, 1000);

        recorder.ondataavailable = (evt) => {
          if (evt.data && evt.data.size > 0) {
            recordedChunksRef.current.push(evt.data);
          }
        };

        recorder.onstop = () => {
          stream.getTracks().forEach((t) => t.stop());
          const mimeType = isVideo ? "video/webm" : recorder.mimeType || "audio/webm";
          const blob = new Blob(recordedChunksRef.current, { type: mimeType });
          if (blob.size > 0) {
            const url = URL.createObjectURL(blob);
            const dur = Math.max(1, Math.round((Date.now() - startedTime) / 1000));
            const clip: SavedAudioClip = {
              id: `rec-${Date.now()}`,
              meetingId: meetingObj.id,
              title: `${meetingObj.title} — ${isVideo ? "Screen & Audio Recording" : "Session Recording"}`,
              url,
              mimeType,
              durationSec: dur,
              createdAt: new Date().toISOString(),
              kind: isVideo ? "video_recording" : "live_recording",
            };
            setSavedAudioClips((prev) => [clip, ...prev]);
            showToast(
              "success",
              isVideo ? "Session screen & audio recording saved." : "Meeting audio recording saved."
            );
          }
        };

        recorder.start(1000);
      } catch {
        showToast("error", "Permission is required to record session.");
      }
    },
    [isRecordingAudio, recordingMode, selectedAudioDeviceId, showToast]
  );

  const loadMeetings = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiClient.listMeetings();
      setMeetings(res.data.meetings);
      if (res.data.meetings.length > 0 && !selected) {
        const detail = await apiClient.getMeeting(res.data.meetings[0].id);
        setSelected(detail.data.meeting);
      }
    } catch (err) {
      showToast("error", err instanceof ApiError ? err.message : "Failed to load meetings.");
    } finally {
      setLoading(false);
    }
  }, [selected, showToast]);

  useEffect(() => {
    loadMeetings();
    return () => {
      stopAudioCapture(false);
      stopLiveRecording();
      syncNativeStealthMode(false);
    };
  }, [loadMeetings, stopAudioCapture, stopLiveRecording]);

  const sendTranscriptSegment = useCallback(
    async (meetingId: string, text: string, speaker = "Interviewer") => {
      const clean = text.trim();
      if (!clean) return;
      // Local duplicate guard (the backend enforces the same rule): STT can
      // deliver interim and final versions of one utterance back to back.
      const normalized = normalizeForDedupe(clean);
      if (processedQuestionsRef.current.includes(normalized)) return;
      processedQuestionsRef.current = [
        ...processedQuestionsRef.current.slice(-19),
        normalized,
      ];
      setIsGeneratingAnswer(true);
      try {
        const res = await apiClient.appendMeetingTranscript(meetingId, {
          speaker,
          content: clean,
        });
        if (res.data.duplicate) {
          // Backend already holds this exact question — do not append twice.
          return;
        }
        setSelected((prev) => {
          if (!prev || prev.id !== meetingId) return prev;
          const existing = prev.transcripts || [];
          return {
            ...prev,
            transcriptCount: prev.transcriptCount + 1,
            transcripts: [...existing, res.data.transcript],
          };
        });
      } catch {
        // The question was heard but no answer came back — tell the user
        // instead of silently dropping the caption (throttled: segments
        // can arrive several times per minute while the backend is down).
        const now = Date.now();
        if (now - listeningErrorToastAtRef.current > 10_000) {
          listeningErrorToastAtRef.current = now;
          showToast(
            "error",
            "Question heard, but the backend could not generate an answer. Check your connection and try again."
          );
        }
      } finally {
        setIsGeneratingAnswer(false);
      }
    },
    [showToast]
  );

  const handleRegenerateSegment = useCallback(
    async (segment: MeetingTranscriptItem, style: "shorter" | "detailed") => {
      if (!selected || regeneratingSegmentId) return;
      setRegeneratingSegmentId(segment.id);
      try {
        const res = await apiClient.regenerateMeetingTranscript(selected.id, segment.id, style);
        setSelected((prev) =>
          prev
            ? {
                ...prev,
                transcripts: (prev.transcripts || []).map((s) =>
                  s.id === segment.id ? res.data.transcript : s
                ),
              }
            : prev
        );
        showToast("success", style === "shorter" ? "Shorter answer ready." : "Detailed answer ready.");
      } catch (err) {
        showToast(
          "error",
          err instanceof ApiError ? err.message : "Could not regenerate the answer."
        );
      } finally {
        setRegeneratingSegmentId(null);
      }
    },
    [regeneratingSegmentId, selected, showToast]
  );

  const startSystemAudio = useCallback(async () => {
    if (!selected) return;
    if (!isSystemAudioSupported()) {
      showToast(
        "error",
        "Shared tab/window audio is not supported in this browser — use Chrome or Edge on desktop, or use the microphone source."
      );
      setSystemAudioStatus("Not supported in this browser (Chrome/Edge desktop required).");
      return;
    }
    try {
      const handle = await startSystemAudioCapture({
        chunkMs: systemChunkMs,
        language: voiceSettings?.inputLanguage || "en-US",
        callbacks: {
          onTranscript: (text, meta) => {
            setLiveCaption(text);
            sendTranscriptSegment(selected.id, text, "Interviewer");
            if (meta.requiresLocalEngine) {
              setSystemAudioStatus(
                "Heard audio, but no Whisper engine is configured — connect an OpenAI-compatible provider key in Settings."
              );
            }
          },
          onLevel: (level) => setSystemLevel(level),
          onStatus: (status) => setSystemAudioStatus(status),
          onError: (message) => {
            showToast("error", message);
            setSystemAudioStatus(message);
            systemCapturingRef.current = false;
            setIsSystemCapturing(false);
            systemHandleRef.current = null;
          },
        },
      });
      systemHandleRef.current = handle;
      systemCapturingRef.current = true;
      setIsSystemCapturing(true);
      showToast(
        "success",
        "Capturing shared tab/window audio. Questions will be transcribed in chunks and answered automatically."
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : "Could not start shared audio capture.";
      showToast("error", message.replace(/^SYSTEM_AUDIO_[A-Z_]+: /, "").replace(/^NO_AUDIO_TRACK: /, ""));
      setSystemAudioStatus(message.replace(/^SYSTEM_AUDIO_[A-Z_]+: /, ""));
    }
  }, [selected, sendTranscriptSegment, showToast, systemChunkMs, voiceSettings?.inputLanguage]);

  const startMeetingRecognitionLoop = useCallback(
    (activeMeetingId: string) => {
      if (!isListeningRef.current) return;
      lastSentFinalRef.current = "";
      voiceHandleRef.current = startLocalVoiceRecognition({
        language: voiceSettings?.inputLanguage || "en-US",
        onInterim: (fullText: string, confidence: number) => {
          if (confidence > 0) setSttConfidence(confidence);
          // Shared-audio transcription owns the pipeline while active —
          // ignoring mic captions prevents duplicate processing of the
          // same interview audio heard through speakers.
          if (systemCapturingRef.current) return;
          const prevSent = lastSentFinalRef.current;
          const pendingDelta = fullText.startsWith(prevSent)
            ? fullText.slice(prevSent.length).trim()
            : fullText.trim();

          setLiveCaption(pendingDelta);

          if (interimCommitTimerRef.current) {
            window.clearTimeout(interimCommitTimerRef.current);
          }
          if (pendingDelta) {
            // Commit only once the utterance is long enough (or ends a
            // sentence), waiting `commitDelayMs` of silence as configured
            // by sensitivity — this is the end-of-question detection.
            const wordCount = pendingDelta.split(/\s+/).filter(Boolean).length;
            const sentenceFinal = /[?.!]["')\]]?\s*$/.test(pendingDelta);
            if (wordCount >= minWordsForSensitivity(sensitivity) || sentenceFinal) {
              interimCommitTimerRef.current = window.setTimeout(() => {
                lastSentFinalRef.current = fullText;
                setLiveCaption("");
                sendTranscriptSegment(activeMeetingId, pendingDelta, "Interviewer");
              }, commitDelayMs(pendingDelta, sensitivity));
            }
          }
        },
        onFinal: (fullText: string, confidence: number) => {
          if (confidence > 0) setSttConfidence(confidence);
          if (systemCapturingRef.current) return;
          if (interimCommitTimerRef.current) {
            window.clearTimeout(interimCommitTimerRef.current);
            interimCommitTimerRef.current = null;
          }
          const prevSent = lastSentFinalRef.current;
          const delta = fullText.startsWith(prevSent)
            ? fullText.slice(prevSent.length).trim()
            : fullText.trim();
          lastSentFinalRef.current = fullText;
          if (delta) {
            setLiveCaption("");
            sendTranscriptSegment(activeMeetingId, delta, "Interviewer");
          }
        },
        onError: (msg: string) => {
          if (msg === "not-allowed" || msg === "service-not-allowed") {
            showToast("error", "Microphone access denied by browser.");
            stopAudioCapture(true);
            return;
          }
          // Other recognition failures used to loop silently forever while
          // the UI kept showing "listening". Surface them (throttled,
          // because the restart loop re-fires while the cause persists).
          const messages: Record<string, string> = {
            network:
              "Browser speech service unreachable — live captions need Chrome/Edge with an internet connection.",
            "audio-capture": "No microphone found. Connect a mic and allow microphone access for this site.",
            "language-not-supported":
              "Input language is not supported by browser speech recognition. Switch Voice input language to English (US) in Settings.",
            "start-failed": "Microphone is busy with another listener — retrying automatically.",
          };
          const message = messages[msg];
          if (message) {
            const now = Date.now();
            if (now - listeningErrorToastAtRef.current > 10_000) {
              listeningErrorToastAtRef.current = now;
              showToast("error", message);
            }
          }
        },
        onEnd: () => {
          if (isListeningRef.current) {
            restartTimerRef.current = window.setTimeout(
              () => startMeetingRecognitionLoop(activeMeetingId),
              300
            );
          }
        },
      });
    },
    [
      sendTranscriptSegment,
      sensitivity,
      showToast,
      stopAudioCapture,
      voiceSettings?.inputLanguage,
    ]
  );

  const fetchConnectedCalendarMeetings = useCallback(async () => {
    setSyncingCalendar(true);
    try {
      const intRes = await apiClient.listIntegrations().catch(() => null);
      const integrations = intRes?.data?.integrations || [];
      const calConn = integrations.find((i) =>
        ["google_calendar", "calendar", "outlook", "icloud_calendar"].includes(
          i.provider.toLowerCase()
        ) && i.status === "connected"
      );

      if (calConn || calendarConnected) {
        const targetProvider = calConn ? calConn.provider : "google_calendar";
        const res = await apiClient.executeIntegrationAction(targetProvider, {
          action: "list_events",
        });
        const events = (res.data?.evidence?.events as any[]) || [];
        if (events.length > 0) {
          setScheduledMeetings((prev) => {
            const map = new Map<string, ScheduledCalendarMeeting>();
            prev.forEach((m) => map.set(m.id, m));
            events.forEach((ev) => {
              map.set(ev.id, {
                id: ev.id,
                title: ev.title,
                scheduledAt: ev.scheduledAt,
                meetingUrl: ev.meetingUrl || "",
                provider: (ev.provider as any) || "Google Calendar",
                autoJoinAndRecord: ev.autoJoinAndRecord ?? true,
              });
            });
            const merged = Array.from(map.values()).sort(
              (a, b) => new Date(a.scheduledAt).getTime() - new Date(b.scheduledAt).getTime()
            );
            localStorage.setItem(CALENDAR_STORAGE_KEY, JSON.stringify(merged));
            return merged;
          });
          setCalendarConnected(true);
          localStorage.setItem("nohbyone.meetings.calendarConnected", "true");
        }
      }
    } catch {
      // Offline fallback
    } finally {
      setSyncingCalendar(false);
    }
  }, [calendarConnected]);

  useEffect(() => {
    fetchConnectedCalendarMeetings();
  }, [fetchConnectedCalendarMeetings]);

  const activateListeningOnMeeting = useCallback(
    (meetingObj: MeetingItem, alsoRecordAudio = false) => {
      if (!isSpeechRecognitionSupported()) {
        showToast("error", "Speech recognition unavailable in this browser.");
        return;
      }
      setIsListening(true);
      isListeningRef.current = true;
      if (typeof window !== "undefined") {
        sessionStorage.setItem("nohbyone.meetingMicOn", "true");
      }
      window.dispatchEvent(new CustomEvent("nohby-manual-mic", { detail: { active: true } }));

      void refreshAudioDevices();
      startMicLevelMonitor(
        (levels) => {
          setWaveLevels(levels);
        },
        WAVE_BARS.length,
        selectedAudioDeviceId || undefined
      ).then((stopFn) => {
        stopMonitorRef.current = stopFn;
      });

      startMeetingRecognitionLoop(meetingObj.id);
      if (alsoRecordAudio) {
        void startLiveRecording(meetingObj);
      }
    },
    [
      refreshAudioDevices,
      selectedAudioDeviceId,
      showToast,
      startLiveRecording,
      startMeetingRecognitionLoop,
    ]
  );

  const loadAnalytics = useCallback(async () => {
    setAnalyticsLoading(true);
    try {
      const res = await apiClient.getMeetingAnalytics(analyticsDays);
      setAnalyticsData(res.data);
    } catch (err) {
      showToast(
        "error",
        err instanceof ApiError ? err.message : "Failed to load interview analytics."
      );
    } finally {
      setAnalyticsLoading(false);
    }
  }, [analyticsDays, showToast]);

  useEffect(() => {
    if (activeTab === "analytics") void loadAnalytics();
  }, [activeTab, loadAnalytics]);

  // New session = fresh dedupe memory and confidence display.
  useEffect(() => {
    processedQuestionsRef.current = [];
    setSttConfidence(null);
    setLiveCaption("");
  }, [selected?.id]);

  // Resume persistent mic if user left it On
  const resumedOnceRef = useRef(false);
  useEffect(() => {
    if (resumedOnceRef.current || !selected || selected.status === "completed") return;
    if (isListening) {
      resumedOnceRef.current = true;
      activateListeningOnMeeting(selected, false);
    }
  }, [activateListeningOnMeeting, isListening, selected]);

  // Calendar Watcher: checks every 12s for upcoming scheduled meetings & auto-joins/records
  useEffect(() => {
    if (scheduledMeetings.length === 0) return;

    const timer = window.setInterval(async () => {
      const nowMs = Date.now();
      let changed = false;
      const updatedList = [...scheduledMeetings];

      for (let i = 0; i < updatedList.length; i++) {
        const item = updatedList[i];
        const targetMs = new Date(item.scheduledAt).getTime();
        if (Number.isNaN(targetMs)) continue;

        const diffMs = targetMs - nowMs;
        if (diffMs <= 60_000 && diffMs >= -600_000 && !item.notified) {
          item.notified = true;
          changed = true;

          showToast("info", `Meeting Time Now: "${item.title}"`);
          if ("Notification" in window && Notification.permission === "granted") {
            new Notification(`NohbyAI Meeting Alert: ${item.title}`, {
              body: item.autoJoinAndRecord
                ? "Auto-joining, recording, and taking notes for your meeting now."
                : "Your scheduled meeting is starting now.",
              icon: "/icon-white.png",
            });
          }

          if (item.autoJoinAndRecord && !item.autoStarted) {
            item.autoStarted = true;
            if (item.meetingUrl && /^https?:\/\//i.test(item.meetingUrl)) {
              window.open(item.meetingUrl, "_blank", "noopener,noreferrer");
            }
            try {
              const res = await apiClient.createMeeting({
                title: item.title,
                meetingType: "meeting",
                provider: "local_audio",
                stealthMode: true,
              });
              setSelected(res.data.meeting);
              setMeetings((prev) => [res.data.meeting, ...prev]);
              activateListeningOnMeeting(res.data.meeting, true);
            } catch {
              // Ignore
            }
          }
        }
      }

      if (changed) {
        setScheduledMeetings(updatedList);
        localStorage.setItem(CALENDAR_STORAGE_KEY, JSON.stringify(updatedList));
      }
    }, 12000);

    return () => window.clearInterval(timer);
  }, [activateListeningOnMeeting, scheduledMeetings, showToast]);

  const handleSelectMeeting = async (id: string) => {
    stopAudioCapture(true);
    stopLiveRecording();
    setGeneratedDocText(null);
    try {
      const res = await apiClient.getMeeting(id);
      setSelected(res.data.meeting);
    } catch (err) {
      showToast("error", err instanceof ApiError ? err.message : "Failed to load session.");
    }
  };

  const handleStartSession = async (e: React.FormEvent) => {
    e.preventDefault();
    const sessionTitle = title.trim() || "New Meeting Session";
    setStarting(true);
    stopAudioCapture(true);
    try {
      const res = await apiClient.createMeeting({
        title: sessionTitle,
        meetingType,
        provider: "local_audio",
        stealthMode: true,
      });
      setTitle("");
      setShowNewSessionForm(false);
      setSelected(res.data.meeting);
      await loadMeetings();
      showToast("success", "Session created.");
    } catch (err) {
      showToast("error", err instanceof ApiError ? err.message : "Failed to start session.");
    } finally {
      setStarting(false);
    }
  };

  const handleToggleStealthCard = async () => {
    const next = !showStealthCard;
    setShowStealthCard(next);
    setStealthCardMinimized(false);
    await syncNativeStealthMode(next);
    if (selected) {
      apiClient.toggleMeetingStealth(selected.id, next).catch(() => null);
    }
  };

  const toggleBackgroundMic = () => {
    if (!selected) {
      showToast("info", "Select or create a session first.");
      return;
    }
    if (isListening) {
      stopAudioCapture(true);
      return;
    }
    activateListeningOnMeeting(selected, false);
  };

  const handleStopAndSummarise = async () => {
    if (!selected) return;
    stopAudioCapture(true);
    stopLiveRecording();
    setActionsMenuOpen(false);
    try {
      const res = await apiClient.stopMeeting(selected.id);
      setSelected(res.data.meeting);
      setActiveTab("notes");
      showToast("success", "Session completed and key points extracted.");
      await loadMeetings();
    } catch (err) {
      showToast("error", err instanceof ApiError ? err.message : "Failed to summarise.");
    }
  };

  const handleDeleteSegment = async (segmentId: string) => {
    if (!selected) return;
    try {
      const res = await apiClient.deleteMeetingTranscript(selected.id, segmentId);
      setSelected(res.data.meeting);
      showToast("info", "Transcript entry deleted.");
    } catch (err) {
      showToast("error", err instanceof ApiError ? err.message : "Failed to delete entry.");
    }
  };

  const handleSaveNotes = async () => {
    if (!selected || savingNotes) return;
    setSavingNotes(true);
    try {
      const res = await apiClient.updateMeeting(selected.id, {
        summary: currentNotes,
      });
      setSelected(res.data.meeting);
      showToast("success", "Meeting notes saved.");
    } catch (err) {
      showToast("error", err instanceof ApiError ? err.message : "Failed to save meeting notes.");
    } finally {
      setSavingNotes(false);
    }
  };

  const handleDownloadTranscript = () => {
    if (!selected) return;
    setActionsMenuOpen(false);
    const lines = [
      `MEETING TRANSCRIPT: ${selected.title}`,
      `Date: ${new Date(selected.startedAt).toLocaleString()}`,
      `Type: ${selected.meetingType.toUpperCase()}`,
      "",
      ...(selected.transcripts || []).flatMap((seg, i) => [
        `${i + 1}. [${seg.speaker}] (${new Date(seg.createdAt).toLocaleTimeString()}):`,
        `   ${cleanDisplayText(seg.content)}`,
        ...(seg.aiHint ? [`   Suggested Answer: ${cleanFirstPersonAnswer(seg.aiHint)}`] : []),
        "",
      ]),
    ];
    if (currentNotes) {
      lines.push("MEETING NOTES:", currentNotes);
    }
    const blob = new Blob([lines.join("\n")], { type: "text/plain;charset=utf-8" });
    downloadBlob(blob, `${selected.title.replace(/\s+/g, "-")}-Transcript.txt`);
    showToast("success", "Transcript downloaded.");
  };

  const handleGenerateDocument = async () => {
    if (!selected || generatingDoc) return;
    setGeneratingDoc(true);
    setActionsMenuOpen(false);
    try {
      const res = await apiClient.generateMeetingDocument(selected.id, {
        notes: currentNotes,
      });
      setGeneratedDocText(res.data.documentText);
      setGeneratedDocFilename(res.data.filename);
      setActiveTab("notes");
      const blob = new Blob([res.data.documentText], { type: "text/markdown;charset=utf-8" });
      downloadBlob(blob, res.data.filename);
      showToast("success", `Document saved to Library & downloaded (${res.data.filename}).`);
    } catch (err) {
      showToast("error", err instanceof ApiError ? err.message : "Failed to generate document.");
    } finally {
      setGeneratingDoc(false);
    }
  };

  const handleConvertMeetingToAudioAndExport = async () => {
    if (!selected || convertingAudio) return;
    setConvertingAudio(true);
    setActionsMenuOpen(false);
    try {
      const res = await apiClient.exportMeetingAudio(selected.id, {
        notes: currentNotes,
        voiceType: voiceSettings?.voiceType || "female",
        language: voiceSettings?.inputLanguage || "en-US",
      });
      const speech = res.data.audio;
      if (speech.audioBase64) {
        const mime = speech.mimeType || "audio/mpeg";
        const byteChars = atob(speech.audioBase64);
        const byteNumbers = new Array(byteChars.length);
        for (let i = 0; i < byteChars.length; i++) {
          byteNumbers[i] = byteChars.charCodeAt(i);
        }
        const byteArray = new Uint8Array(byteNumbers);
        const blob = new Blob([byteArray], { type: mime });
        const url = URL.createObjectURL(blob);

        const clip: SavedAudioClip = {
          id: `neural-${Date.now()}`,
          meetingId: selected.id,
          title: `${selected.title} — Audio Brief`,
          url,
          mimeType: mime,
          durationSec: Math.max(8, Math.round(res.data.narrationText.length / 14)),
          createdAt: new Date().toISOString(),
          kind: "neural_brief",
        };
        setSavedAudioClips((prev) => [clip, ...prev]);
        downloadBlob(blob, res.data.filename);
        setActiveTab("audio");
        showToast("success", `Audio exported (${res.data.filename}).`);
      } else {
        // Meeting responses are text-only by design — never spoken aloud.
        showToast(
          "info",
          "No audio file was returned. The meeting brief is available as text in Notes."
        );
      }
    } catch (err) {
      showToast("error", err instanceof ApiError ? err.message : "Failed to convert meeting to audio.");
    } finally {
      setConvertingAudio(false);
    }
  };

  const handleSaveRecordingToLibrary = async (clip: SavedAudioClip) => {
    try {
      const resp = await fetch(clip.url);
      const blob = await resp.blob();
      const textSummary = [
        `MEETING AUDIO ARCHIVE: ${clip.title}`,
        `Recorded At: ${clip.createdAt}`,
        `Duration: ${clip.durationSec}s | Format: ${clip.mimeType}`,
        `Size: ${blob.size} bytes`,
        "",
        `Notes: ${currentNotes || selected?.summary || "Audio recording archived from Meetings."}`,
      ].join("\n");
      const summaryFile = new File(
        [textSummary],
        `${clip.title.replace(/[^a-zA-Z0-9_-]+/g, "-")}-Audio-Archive.md`,
        { type: "text/markdown" }
      );
      await apiClient.uploadFile(summaryFile);
      showToast("success", "Audio recording saved to Library.");
    } catch (err) {
      showToast("error", err instanceof ApiError ? err.message : "Failed to save to Library.");
    }
  };

  const handleConnectCalendar = async () => {
    try {
      const providerKey =
        calendarProvider === "Google Calendar"
          ? "google_calendar"
          : calendarProvider === "iCloud Calendar"
            ? "icloud_calendar"
            : "google_calendar";
      await apiClient
        .connectIntegration(providerKey, {
          accountLabel: user?.email || "Primary Calendar",
          scopes: ["calendar.read", "calendar.events", "meetings.auto_join"],
        })
        .catch(() => null);
      setCalendarConnected(true);
      localStorage.setItem("nohbyone.meetings.calendarConnected", "true");
      if ("Notification" in window && Notification.permission === "default") {
        Notification.requestPermission().catch(() => {});
      }
      showToast("success", `${calendarProvider} connected.`);
    } catch {
      setCalendarConnected(true);
      localStorage.setItem("nohbyone.meetings.calendarConnected", "true");
    }
  };

  const handleScheduleCalendarMeeting = (e: React.FormEvent) => {
    e.preventDefault();
    const cleanTitle = calTitle.trim();
    if (!cleanTitle || !calDateTime) return;
    const item: ScheduledCalendarMeeting = {
      id: `cal-${Date.now()}`,
      title: cleanTitle,
      scheduledAt: calDateTime,
      meetingUrl: calUrl.trim(),
      provider: calendarProvider,
      autoJoinAndRecord: calAutoJoin,
    };
    const next = [item, ...scheduledMeetings];
    setScheduledMeetings(next);
    localStorage.setItem(CALENDAR_STORAGE_KEY, JSON.stringify(next));
    setCalTitle("");
    setCalUrl("");
    showToast("success", `Saved "${cleanTitle}" to calendar.`);
  };

  const handleDeleteCalendarMeeting = (id: string) => {
    const next = scheduledMeetings.filter((m) => m.id !== id);
    setScheduledMeetings(next);
    localStorage.setItem(CALENDAR_STORAGE_KEY, JSON.stringify(next));
    showToast("info", "Calendar meeting removed.");
  };

  const handleTriggerScheduledMeetingNow = async (item: ScheduledCalendarMeeting) => {
    if (item.meetingUrl && /^https?:\/\//i.test(item.meetingUrl)) {
      window.open(item.meetingUrl, "_blank", "noopener,noreferrer");
    }
    try {
      const res = await apiClient.createMeeting({
        title: item.title,
        meetingType: "meeting",
        provider: "local_audio",
        stealthMode: true,
      });
      setSelected(res.data.meeting);
      setMeetings((prev) => [res.data.meeting, ...prev]);
      setActiveTab("transcript");
      activateListeningOnMeeting(res.data.meeting, item.autoJoinAndRecord);
      showToast("success", `Started "${item.title}".`);
    } catch (err) {
      showToast("error", err instanceof ApiError ? err.message : "Failed to start meeting.");
    }
  };

  const handlePushActionsToTasks = async () => {
    if (!selected || pushingTasks) return;
    setActionsMenuOpen(false);
    const items = selected.actionItems?.length
      ? selected.actionItems
      : [`Follow up on "${selected.title}" notes`];
    setPushingTasks(true);
    try {
      for (const act of items.slice(0, 3)) {
        await apiClient.createTask({
          instruction: act,
          deviceId: currentDeviceId,
          source: "meeting_action_items",
        });
      }
      showToast("success", `Added ${Math.min(items.length, 3)} action item(s) to Tasks.`);
    } catch (err) {
      showToast("error", err instanceof ApiError ? err.message : "Failed to push tasks.");
    } finally {
      setPushingTasks(false);
    }
  };

  const handleDelete = async (id: string) => {
    try {
      await apiClient.deleteMeeting(id);
      if (selected?.id === id) setSelected(null);
      await loadMeetings();
      showToast("info", "Session deleted.");
    } catch (err) {
      showToast("error", err instanceof ApiError ? err.message : "Delete failed.");
    }
  };

  const latestSegment =
    selected?.transcripts && selected.transcripts.length > 0
      ? selected.transcripts[selected.transcripts.length - 1]
      : null;

  // Fully automatic capture means the candidate's own speech also becomes
  // (conversation) segments. The answer panel must keep showing the most
  // recent *answered* segment so the response never blanks while reading.
  const latestAnsweredSegment =
    selected?.transcripts && selected.transcripts.length > 0
      ? ([...selected.transcripts].reverse().find((s) => s.aiHint) ?? null)
      : null;

  // Sync External Screen-Share-Invisible Floating Stealth Card Window & Device Overlay
  const syncExternalStealthCard = useCallback(() => {
    // 1. Sync unified device background overlay
    window.dispatchEvent(
      new CustomEvent("nohby-meeting-stealth-sync", {
        detail: {
          meetingId: selected?.id,
          meetingTitle: selected?.title,
          isListening,
          question: liveCaption || (latestSegment ? cleanDisplayText(latestSegment.content) : ""),
          answer: latestAnsweredSegment?.aiHint
            ? cleanFirstPersonAnswer(latestAnsweredSegment.aiHint)
            : "",
          analysis: latestAnsweredSegment?.aiAnalysis
            ? {
                category: latestAnsweredSegment.aiAnalysis.category,
                topic: latestAnsweredSegment.aiAnalysis.topic,
                isFollowUp: latestAnsweredSegment.aiAnalysis.isFollowUp,
              }
            : undefined,
          autoSwitchToMeeting: Boolean(liveCaption || latestAnsweredSegment?.aiHint),
        },
      })
    );

    const win = stealthPopupRef.current;
    if (!win || win.closed) return;
    const doc = win.document;
    const qEl = doc.getElementById("stealth-caught-q");
    const aEl = doc.getElementById("stealth-first-person-a");
    const statusEl = doc.getElementById("stealth-live-badge");

    if (statusEl) {
      statusEl.textContent = isListening
        ? "LISTENING • SCREEN-SHARE PROTECTED"
        : "STANDBY • SCREEN-SHARE PROTECTED";
    }
    if (qEl) {
      qEl.textContent =
        liveCaption ||
        (latestSegment
          ? cleanDisplayText(latestSegment.content)
          : "Waiting for question...");
    }
    if (aEl) {
      aEl.textContent = latestAnsweredSegment?.aiHint
        ? cleanFirstPersonAnswer(latestAnsweredSegment.aiHint)
        : "Your first-person response will appear here when a question is detected.";
    }
  }, [isListening, latestAnsweredSegment, latestSegment, liveCaption, selected]);

  useEffect(() => {
    syncExternalStealthCard();
  }, [syncExternalStealthCard]);

  useEffect(() => {
    const onToggleMeetingMic = () => {
      toggleBackgroundMic();
    };
    window.addEventListener("nohby-toggle-meeting-mic", onToggleMeetingMic);
    return () => {
      window.removeEventListener("nohby-toggle-meeting-mic", onToggleMeetingMic);
    };
  }, [toggleBackgroundMic]);

  const toggleExternalStealthCardWindow = async () => {
    setActionsMenuOpen(false);
    await syncNativeStealthMode(true);

    // Launch or switch unified device desktop overlay to meeting stealth mode
    window.dispatchEvent(
      new CustomEvent("nohby-launch-device-overlay", {
        detail: { mode: "meeting" },
      })
    );
    setExternalStealthActive(true);
    showToast(
      "success",
      "Meeting stealth card floating on device background (Invisible in Screen Share)."
    );
  };

  // Free 360° pointer dragging handlers for Stealth Card Modal
  const handleCardPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    // Don't start drag when clicking buttons inside the header
    if ((e.target as HTMLElement).closest("button")) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    dragOriginRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      origX: cardPos.x,
      origY: cardPos.y,
    };
  };

  const handleCardPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragOriginRef.current) return;
    const dx = e.clientX - dragOriginRef.current.startX;
    const dy = e.clientY - dragOriginRef.current.startY;
    const maxW = typeof window !== "undefined" ? window.innerWidth - 120 : 1400;
    const maxH = typeof window !== "undefined" ? window.innerHeight - 60 : 900;
    setCardPos({
      x: Math.max(8, Math.min(maxW, dragOriginRef.current.origX + dx)),
      y: Math.max(8, Math.min(maxH, dragOriginRef.current.origY + dy)),
    });
  };

  const handleCardPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!dragOriginRef.current) return;
    dragOriginRef.current = null;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // Ignore
    }
  };

  // Corner resize pointer handlers
  const handleResizePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.stopPropagation();
    e.currentTarget.setPointerCapture(e.pointerId);
    resizeOriginRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      origW: cardSize.width,
      origH: cardSize.height,
    };
  };

  const handleResizePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!resizeOriginRef.current) return;
    const dx = e.clientX - resizeOriginRef.current.startX;
    const dy = e.clientY - resizeOriginRef.current.startY;
    setCardSize({
      width: Math.max(380, Math.min(960, resizeOriginRef.current.origW + dx)),
      height: Math.max(230, Math.min(720, resizeOriginRef.current.origH + dy)),
    });
  };

  const handleResizePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!resizeOriginRef.current) return;
    resizeOriginRef.current = null;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {
      // Ignore
    }
  };

  return (
    <div className="flex min-h-[calc(100vh-5.5rem)] w-full flex-col gap-4 lg:h-[calc(100vh-5.25rem)] lg:flex-row lg:overflow-hidden">
      {/* ============================================================
          LEFT SIDEBAR: Standard Split-Pane Sessions List
          (Matches Scheduled Tasks clean layout)
          ============================================================ */}
      {leftSidebarOpen && (
        <aside className="flex w-full shrink-0 flex-col border-b border-zinc-200/80 pb-4 dark:border-white/[0.08] lg:h-full lg:w-64 lg:border-b-0 lg:border-r lg:border-zinc-200/80 lg:pr-4 lg:pb-0 dark:lg:border-white/[0.08]">
          <div className="flex items-center justify-between px-2 py-1.5">
            <h2 className="font-display text-sm font-semibold text-zinc-900 dark:text-white">Meetings</h2>
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => setShowNewSessionForm((v) => !v)}
                title="New session"
                className="flex h-7 w-7 items-center justify-center rounded-lg text-zinc-500 transition hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/[0.06] dark:hover:text-white"
              >
                <Plus className="h-4 w-4" />
              </button>
              <button
                type="button"
                onClick={() => setLeftSidebarOpen(false)}
                title="Hide Meetings sidebar"
                className="flex h-7 w-7 items-center justify-center rounded-lg text-zinc-500 transition hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/[0.06] dark:hover:text-white"
              >
                <PanelLeftClose className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          {/* + New session button */}
          <button
            type="button"
            onClick={() => setShowNewSessionForm((v) => !v)}
            className="mt-1 flex items-center gap-2 rounded-xl px-2.5 py-2 text-left text-xs font-medium text-zinc-800 transition hover:bg-zinc-100 dark:text-white dark:hover:bg-white/[0.06]"
          >
            <Plus className="h-4 w-4 text-zinc-500 dark:text-zinc-300" />
            <span>New session</span>
          </button>

          {showNewSessionForm && (
            <form
              onSubmit={handleStartSession}
              className="mt-2 space-y-2 rounded-xl border border-zinc-200/80 bg-white p-2.5 shadow-xs dark:border-white/[0.08] dark:bg-[#101624]"
            >
              <input
                type="text"
                autoFocus
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="Session title..."
                className="studio-input h-8 w-full rounded-lg px-2.5 text-xs"
              />
              <div className="flex items-center gap-1.5">
                <select
                  value={meetingType}
                  onChange={(e) => setMeetingType(e.target.value as typeof meetingType)}
                  className="studio-input h-8 flex-1 rounded-lg px-2 text-xs"
                >
                  <option value="interview">Interview</option>
                  <option value="meeting">Meeting</option>
                  <option value="standup">Standup</option>
                  <option value="client_call">Client Call</option>
                </select>
                <button
                  type="submit"
                  disabled={starting}
                  className="btn-ivory inline-flex h-8 items-center rounded-lg px-3 text-xs"
                >
                  {starting ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : "Start"}
                </button>
              </div>
            </form>
          )}

          {/* Sessions List */}
          <div className="mt-3 flex-1 overflow-y-auto px-1">
            <p className="px-1.5 text-[11px] font-medium text-zinc-500 dark:text-zinc-400">
              Sessions ({meetings.length})
            </p>
            <div className="mt-1.5 space-y-1">
              {loading ? (
                <div className="flex items-center gap-2 px-2 py-4 text-xs text-zinc-500 dark:text-zinc-400">
                  <Loader2 className="h-3.5 w-3.5 animate-spin text-zinc-400" />
                  Loading...
                </div>
              ) : meetings.length === 0 ? (
                <div className="px-2 py-3 text-xs text-zinc-500">No sessions yet</div>
              ) : (
                meetings.map((m) => {
                  const isSelected = selected?.id === m.id;
                  return (
                    <div
                      key={m.id}
                      onClick={() => handleSelectMeeting(m.id)}
                      className={`group flex cursor-pointer items-center justify-between gap-2 rounded-xl px-2.5 py-2 text-left transition ${
                        isSelected
                          ? "bg-zinc-200/80 text-zinc-950 dark:bg-white/[0.08] dark:text-white font-medium"
                          : "text-zinc-700 hover:bg-zinc-100 dark:text-zinc-300 dark:hover:bg-white/[0.04]"
                      }`}
                    >
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-xs font-medium text-zinc-900 dark:text-white">{m.title}</p>
                        <p className="mt-0.5 truncate text-[11px] text-zinc-500 dark:text-zinc-400">
                          {new Date(m.startedAt).toLocaleDateString([], {
                            month: "short",
                            day: "numeric",
                          })}{" "}
                          · {m.meetingType.replace("_", " ")}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          handleDelete(m.id);
                        }}
                        className="rounded p-1 text-zinc-500 opacity-0 transition group-hover:opacity-100 hover:bg-rose-500/15 hover:text-rose-400"
                        title="Delete session"
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </aside>
      )}

      {/* ============================================================
          RIGHT MAIN STAGE: Clean Standard Meeting Workspace
          ============================================================ */}
      <section className="flex flex-1 flex-col overflow-hidden">
        {!leftSidebarOpen && (
          <div className="mb-2 flex items-center">
            <button
              type="button"
              onClick={() => setLeftSidebarOpen(true)}
              className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-zinc-200 bg-zinc-100 px-2.5 text-[11px] font-medium text-zinc-700 hover:bg-zinc-200 dark:border-white/[0.1] dark:bg-[#141B2D]/80 dark:text-zinc-300 dark:hover:text-white"
            >
              <PanelLeftOpen className="h-3.5 w-3.5" />
              <span>Sessions</span>
            </button>
          </div>
        )}

        {!selected ? (
          <div className="flex flex-1 flex-col items-center justify-center rounded-2xl border border-zinc-200/80 bg-white p-8 text-center shadow-xs dark:border-white/[0.08] dark:bg-[#101624]">
            <h2 className="font-display text-base font-semibold text-zinc-900 dark:text-white">
              Select or start a meeting session
            </h2>
            <p className="mt-1 max-w-md text-xs text-zinc-500 dark:text-zinc-400">
              Capture live questions, record session audio, save meeting notes, and generate structured documents.
            </p>
            <button
              type="button"
              onClick={() => setShowNewSessionForm(true)}
              className="btn-ivory mt-4 inline-flex h-8 items-center gap-1.5 rounded-lg px-4 text-xs"
            >
              <Plus className="h-3.5 w-3.5" />
              Start New Session
            </button>
          </div>
        ) : (
          <div className="flex flex-1 flex-col overflow-hidden rounded-2xl border border-zinc-200/80 bg-white shadow-xs dark:border-white/[0.08] dark:bg-[#101624]">
            {/* Clean Standard Header Bar */}
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-zinc-200/80 px-5 py-3.5 dark:border-white/[0.08]">
              <div className="min-w-0">
                <h1 className="font-display truncate text-base font-semibold text-zinc-900 dark:text-white">
                  {selected.title}
                </h1>
                <p className="mt-0.5 text-xs text-zinc-500 capitalize dark:text-zinc-400">
                  {selected.meetingType.replace("_", " ")} ·{" "}
                  {new Date(selected.startedAt).toLocaleTimeString([], {
                    hour: "2-digit",
                    minute: "2-digit",
                  })}{" "}
                  · {selected.transcriptCount} segment{selected.transcriptCount === 1 ? "" : "s"}
                </p>
              </div>

              {/* Standard Control Bar */}
              <div className="flex flex-wrap items-center gap-2">
                {/* 1. Microphone Listen + Compact Sound Equalizer */}
                <div className="flex items-center gap-2 rounded-lg border border-zinc-200 bg-zinc-50 px-2.5 py-1 dark:border-white/[0.1] dark:bg-[#151C2C]">
                  <button
                    type="button"
                    onClick={toggleBackgroundMic}
                    disabled={selected.status === "completed"}
                    className={`inline-flex h-6 items-center gap-1.5 rounded-md px-2 text-xs font-medium transition ${
                      isListening
                        ? "bg-rose-500/20 text-rose-600 dark:text-rose-300"
                        : "bg-white/[0.08] text-white hover:bg-white/[0.14]"
                    }`}
                  >
                    {isListening ? (
                      <>
                        <MicOff className="h-3 w-3" />
                        <span>Stop</span>
                      </>
                    ) : (
                      <>
                        <Mic className="h-3 w-3" />
                        <span>Listen</span>
                      </>
                    )}
                  </button>
                  <div className="flex h-4 w-24 items-center gap-0.5 overflow-hidden">
                    {WAVE_BARS.slice(0, 16).map((baseH, i) => {
                      const level = waveLevels[i] ?? 0.16;
                      const live = isListening || isMicTesting;
                      const h = live
                        ? Math.max(3, Math.min(16, Math.round(3 + level * 14)))
                        : Math.max(3, Math.round(baseH * 0.45));
                      return (
                        <span
                          key={i}
                          style={{ height: `${h}px` }}
                          className={`w-1 flex-1 rounded-full transition-all duration-75 ${
                            live ? "bg-[#00D4FF]" : "bg-zinc-600/50"
                          }`}
                        />
                      );
                    })}
                  </div>
                </div>

                {/* 1b. Live detection controls: mic device, mic test, sensitivity, coach style */}
                <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-zinc-200 bg-zinc-50 px-2 py-1 dark:border-white/[0.1] dark:bg-[#151C2C]">
                  <select
                    value={selectedAudioDeviceId}
                    onChange={(e) => handleSelectAudioDevice(e.target.value)}
                    title="Microphone for level meter and recording. Browser live captions use the system default microphone — set that mic as default in your OS for exact control."
                    className="studio-input h-7 max-w-[170px] rounded-md px-1.5 text-[11px]"
                  >
                    <option value="">Default microphone</option>
                    {audioDevices.map((d, i) => (
                      <option key={d.deviceId || i} value={d.deviceId}>
                        {d.label || `Microphone ${i + 1}`}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    onClick={() => void handleTestMic()}
                    title="Test the selected microphone against the level bars"
                    className={`inline-flex h-7 items-center gap-1 rounded-md px-2 text-[11px] font-medium transition ${
                      isMicTesting
                        ? "bg-sky-500/20 text-sky-700 dark:text-sky-300"
                        : "text-zinc-600 hover:bg-zinc-200/70 dark:text-zinc-300 dark:hover:bg-white/10"
                    }`}
                  >
                    <Mic className="h-3 w-3" />
                    <span>{isMicTesting ? "Testing…" : "Test Mic"}</span>
                  </button>
                  <select
                    value={sensitivity}
                    onChange={(e) => handleSelectSensitivity(e.target.value as Sensitivity)}
                    title="Question detection sensitivity: how much speech/silence makes a complete question"
                    className="studio-input h-7 rounded-md px-1.5 text-[11px]"
                  >
                    {SENSITIVITY_OPTIONS.map((o) => (
                      <option key={o.value} value={o.value}>
                        Sensitivity: {o.value}
                      </option>
                    ))}
                  </select>
                  <select
                    value={coachConfig.personality}
                    onChange={(e) => handleCoachConfigChange({ personality: e.target.value })}
                    title="Answer personality"
                    className="studio-input h-7 rounded-md px-1.5 text-[11px]"
                  >
                    <option value="natural">Natural</option>
                    <option value="confident">Confident</option>
                    <option value="technical">Technical</option>
                    <option value="concise">Concise</option>
                    <option value="senior">Senior style</option>
                  </select>
                  <select
                    value={coachConfig.complexity}
                    onChange={(e) => handleCoachConfigChange({ complexity: e.target.value })}
                    title="Interview level the answers are pitched at"
                    className="studio-input h-7 rounded-md px-1.5 text-[11px]"
                  >
                    <option value="junior">Junior level</option>
                    <option value="mid">Mid level</option>
                    <option value="senior">Senior level</option>
                    <option value="lead">Technical Lead</option>
                  </select>
                  {(() => {
                    const band = confidenceBand(sttConfidence);
                    return band ? (
                      <span
                        className="rounded-full border border-zinc-200 px-2 py-0.5 text-[10px] font-medium text-zinc-600 dark:border-white/10 dark:text-zinc-300"
                        title="Browser speech-recognition confidence for the latest captured words"
                      >
                        STT {band.percent}% · {band.label}
                      </span>
                    ) : null;
                  })()}
                  {isGeneratingAnswer && (
                    <span className="inline-flex items-center gap-1 text-[11px] font-medium text-sky-600 dark:text-sky-300">
                      <Loader2 className="h-3 w-3 animate-spin" /> Generating answer…
                    </span>
                  )}
                </div>

                {/* 1c. Audio Sources: microphone (browser SR) vs shared tab/window audio (Whisper chunks) */}
                <div className="flex basis-full flex-wrap items-center gap-2 rounded-lg border border-zinc-200 bg-zinc-50 px-2.5 py-2 dark:border-white/[0.1] dark:bg-[#151C2C]">
                  <span className="text-[11px] font-semibold text-zinc-600 dark:text-zinc-300">
                    Audio Sources
                  </span>
                  <span
                    className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[10px] font-medium ${
                      isListening
                        ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                        : "border-zinc-200 text-zinc-500 dark:border-white/10 dark:text-zinc-400"
                    }`}
                  >
                    <Mic className="h-3 w-3" />
                    Microphone {isListening ? "· captions live" : "· off"}
                  </span>
                  <button
                    type="button"
                    onClick={() =>
                      isSystemCapturing ? stopSystemAudio() : void startSystemAudio()
                    }
                    disabled={selected.status === "completed"}
                    className={`inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-[11px] font-medium transition disabled:opacity-50 ${
                      isSystemCapturing
                        ? "bg-rose-500/20 text-rose-600 dark:text-rose-300"
                        : "bg-[#00D4FF]/15 text-sky-700 hover:bg-[#00D4FF]/25 dark:text-sky-300"
                    }`}
                  >
                    <Radio className={`h-3 w-3 ${isSystemCapturing ? "animate-pulse" : ""}`} />
                    {isSystemCapturing ? "Stop Sharing Audio" : "Share Tab/Window Audio"}
                  </button>
                  <select
                    value={systemChunkMs}
                    onChange={(e) =>
                      setSystemChunkMs(Number(e.target.value) as SystemAudioChunkMs)
                    }
                    disabled={isSystemCapturing}
                    title="Transcription chunk length for shared audio"
                    className="studio-input h-7 rounded-md px-1.5 text-[11px]"
                  >
                    <option value={3000}>Chunks: 3s</option>
                    <option value={5000}>Chunks: 5s</option>
                    <option value={8000}>Chunks: 8s</option>
                  </select>
                  <div className="h-2.5 w-28 overflow-hidden rounded-full bg-zinc-200 dark:bg-white/10">
                    <div
                      className={`h-full rounded-full transition-all duration-100 ${
                        isSystemCapturing ? "bg-emerald-500" : "bg-zinc-400"
                      }`}
                      style={{ width: `${Math.min(100, Math.max(2, systemLevel * 100))}%` }}
                    />
                  </div>
                  <span className="basis-full text-[10px] leading-relaxed text-zinc-500 dark:text-zinc-400">
                    {systemAudioStatus}
                    {isSystemCapturing &&
                      " While sharing, microphone captions pause so the same audio is never transcribed twice. Chrome captures only the tab/window you pick (enable 'Share tab audio'); this cannot capture audio from other apps silently."}
                  </span>
                </div>

                {/* 2. Audio & Screen Record Toggle */}
                <div className="flex items-center rounded-lg border border-zinc-200 bg-zinc-50 p-0.5 dark:border-white/[0.1] dark:bg-[#151C2C]">
                  <button
                    type="button"
                    onClick={() => setRecordingMode(recordingMode === "screen" ? "audio" : "screen")}
                    title={`Mode: ${recordingMode === "screen" ? "Screen & Audio" : "Audio Only"}. Click to switch.`}
                    disabled={isRecordingAudio}
                    className="flex h-7 items-center gap-1 rounded-md px-2 text-[11px] font-medium text-zinc-700 hover:text-zinc-950 dark:text-zinc-300 dark:hover:text-white disabled:opacity-50"
                  >
                    {recordingMode === "screen" ? (
                      <>
                        <Monitor className="h-3 w-3 text-sky-600 dark:text-[#00D4FF]" />
                        <span className="hidden sm:inline">Screen</span>
                      </>
                    ) : (
                      <>
                        <Headphones className="h-3 w-3 text-emerald-600 dark:text-emerald-400" />
                        <span className="hidden sm:inline">Audio</span>
                      </>
                    )}
                  </button>
                  <button
                    type="button"
                    onClick={() =>
                      isRecordingAudio ? stopLiveRecording() : startLiveRecording(selected)
                    }
                    className={`inline-flex h-7 items-center gap-1.5 rounded-md px-2.5 text-xs font-medium transition ${
                      isRecordingAudio
                        ? "bg-rose-500 text-white shadow-sm"
                        : "bg-zinc-200/80 text-zinc-800 hover:bg-zinc-300 dark:bg-white/10 dark:text-white dark:hover:bg-white/15"
                    }`}
                  >
                    <Radio
                      className={`h-3 w-3 ${isRecordingAudio ? "animate-pulse text-white" : "text-rose-500 dark:text-rose-400"}`}
                    />
                    <span>
                      {isRecordingAudio
                        ? `${Math.floor(recordingSeconds / 60)}:${String(
                            recordingSeconds % 60
                          ).padStart(2, "0")}`
                        : "Record"}
                    </span>
                  </button>
                </div>

                {/* 3. Stealth Card Toggle (Off by default — only opens modal when enabled) */}
                <button
                  type="button"
                  onClick={handleToggleStealthCard}
                  className={`inline-flex h-8 items-center gap-1.5 rounded-lg border px-3 text-xs font-medium transition ${
                    showStealthCard
                      ? "border-emerald-500 bg-emerald-500/15 text-emerald-700 dark:border-white/25 dark:bg-white dark:text-zinc-950"
                      : "border-zinc-200 bg-white text-zinc-700 hover:bg-zinc-50 hover:text-zinc-950 dark:border-white/[0.1] dark:bg-[#151C2C] dark:text-zinc-300 dark:hover:text-white"
                  }`}
                  title="Enable or hide the movable Stealth Answer Card"
                >
                  <Shield className="h-3.5 w-3.5" />
                  <span>Stealth Card: {showStealthCard ? "On" : "Off"}</span>
                </button>

                {/* 4. Standard Actions Dropdown Menu */}
                <div className="relative">
                  <button
                    type="button"
                    onClick={() => setActionsMenuOpen((v) => !v)}
                    className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-zinc-200 bg-white px-3 text-xs font-medium text-zinc-700 transition hover:bg-zinc-50 hover:text-zinc-950 dark:border-white/[0.1] dark:bg-[#151C2C] dark:text-zinc-200 dark:hover:text-white"
                  >
                    <span>Actions</span>
                    <ChevronDown className="h-3.5 w-3.5 text-zinc-400" />
                  </button>

                  {actionsMenuOpen && (
                    <div className="dropdown-surface absolute right-0 top-full z-30 mt-1.5 w-60 rounded-xl border border-white/[0.1] p-1.5 shadow-2xl">
                      <button
                        type="button"
                        disabled={generatingDoc}
                        onClick={handleGenerateDocument}
                        className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs text-zinc-200 hover:bg-white/[0.06]"
                      >
                        <FileText className="h-3.5 w-3.5 text-zinc-400" />
                        <span>Extract Key Points &amp; Generate Doc</span>
                      </button>
                      <button
                        type="button"
                        disabled={convertingAudio}
                        onClick={handleConvertMeetingToAudioAndExport}
                        className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs text-zinc-200 hover:bg-white/[0.06]"
                      >
                        <Headphones className="h-3.5 w-3.5 text-zinc-400" />
                        <span>Convert to Audio &amp; Export</span>
                      </button>
                      <button
                        type="button"
                        onClick={handleDownloadTranscript}
                        className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs text-zinc-200 hover:bg-white/[0.06]"
                      >
                        <Download className="h-3.5 w-3.5 text-zinc-400" />
                        <span>Save Transcript (.txt)</span>
                      </button>
                      <button
                        type="button"
                        onClick={toggleExternalStealthCardWindow}
                        className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs text-zinc-200 hover:bg-white/[0.06]"
                      >
                        <PictureInPicture2 className="h-3.5 w-3.5 text-zinc-400" />
                        <span>
                          {externalStealthActive
                            ? "Close External Background Card"
                            : "Float Card on Device Background"}
                        </span>
                      </button>
                      <button
                        type="button"
                        disabled={pushingTasks}
                        onClick={handlePushActionsToTasks}
                        className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs text-zinc-200 hover:bg-white/[0.06]"
                      >
                        <CheckCircle2 className="h-3.5 w-3.5 text-zinc-400" />
                        <span>Send Action Items to Tasks</span>
                      </button>
                      {selected.status !== "completed" && (
                        <button
                          type="button"
                          onClick={handleStopAndSummarise}
                          className="mt-1 flex w-full items-center gap-2 border-t border-white/[0.06] px-2.5 pt-2 pb-1.5 text-left text-xs text-rose-400 hover:bg-rose-500/10"
                        >
                          <Square className="h-3.5 w-3.5" />
                          <span>End &amp; Summarise Session</span>
                        </button>
                      )}
                    </div>
                  )}
                </div>
              </div>
            </div>

            {/* Clean Standard Underline Tabs */}
            <div className="flex items-center gap-6 border-b border-zinc-200/80 px-5 dark:border-white/[0.08]">
              {(
                [
                  { id: "transcript", label: "Transcript & Answers" },
                  { id: "notes", label: "Notes & Document" },
                  { id: "audio", label: `Recordings (${savedAudioClips.length})` },
                  { id: "calendar", label: `Calendar (${scheduledMeetings.length})` },
                  { id: "analytics", label: "Analytics" },
                ] as const
              ).map((t) => (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setActiveTab(t.id)}
                  className={`border-b-2 py-2.5 text-xs font-medium transition ${
                    activeTab === t.id
                      ? "border-zinc-950 text-zinc-950 dark:border-white dark:text-white font-semibold"
                      : "border-transparent text-zinc-500 hover:text-zinc-800 dark:text-zinc-400 dark:hover:text-zinc-200"
                  }`}
                >
                  {t.label}
                </button>
              ))}
            </div>

            {/* Main Scrollable Content Area */}
            <div className="flex-1 overflow-y-auto p-5">
              {/* TAB 1: TRANSCRIPT & ANSWERS */}
              {activeTab === "transcript" && (
                <div className="mx-auto max-w-3xl space-y-3">
                  {liveCaption && (
                    <div className="flex flex-wrap items-center gap-2 rounded-xl border border-zinc-200 bg-zinc-50 px-4 py-2.5 text-xs text-zinc-800 dark:border-white/[0.1] dark:bg-[#151C2C] dark:text-zinc-300">
                      <span>
                        Listening: &ldquo;{liveCaption}&rdquo;
                      </span>
                      {(() => {
                        const band = confidenceBand(sttConfidence);
                        return band ? (
                          <span className="rounded-full border border-zinc-200 px-2 py-0.5 text-[10px] font-medium text-zinc-500 dark:border-white/10 dark:text-zinc-400">
                            STT confidence {band.percent}% ({band.label})
                          </span>
                        ) : null;
                      })()}
                    </div>
                  )}
                  {isGeneratingAnswer && (
                    <div className="flex items-center gap-2 rounded-xl border border-sky-200 bg-sky-50 px-4 py-2 text-xs text-sky-700 dark:border-sky-400/20 dark:bg-sky-400/10 dark:text-sky-300">
                      <Loader2 className="h-3.5 w-3.5 animate-spin" /> Question captured — generating your answer…
                    </div>
                  )}

                  {!selected.transcripts || selected.transcripts.length === 0 ? (
                    <div className="rounded-xl border border-zinc-200/80 bg-zinc-50 px-5 py-10 text-center dark:border-white/[0.06] dark:bg-[#131926]">
                      <p className="text-xs font-semibold text-zinc-800 dark:text-zinc-200">No transcript segments yet</p>
                      <p className="mt-1 text-xs text-zinc-500 dark:text-zinc-400">
                        Click Listen above or type a question below. NohbyAI will generate a direct first-person response based on your experience.
                      </p>
                    </div>
                  ) : (
                    selected.transcripts.map((seg) => (
                      <div
                        key={seg.id}
                        className="rounded-xl border border-zinc-200/80 bg-white p-4 shadow-xs dark:border-white/[0.07] dark:bg-[#131926]"
                      >
                        <div className="flex items-center justify-between text-xs">
                          <span className="font-semibold text-zinc-900 dark:text-zinc-200">{seg.speaker}</span>
                          <div className="flex items-center gap-2">
                            <span className="text-[11px] text-zinc-500">
                              {new Date(seg.createdAt).toLocaleTimeString([], {
                                hour: "2-digit",
                                minute: "2-digit",
                              })}
                            </span>
                            <button
                              type="button"
                              onClick={() => handleDeleteSegment(seg.id)}
                              className="rounded p-1 text-zinc-500 hover:bg-rose-500/15 hover:text-rose-400"
                              title="Delete entry"
                            >
                              <Trash2 className="h-3 w-3" />
                            </button>
                          </div>
                        </div>

                        <p className="mt-1.5 text-xs leading-relaxed text-zinc-800 dark:text-zinc-200">
                          {cleanDisplayText(seg.content)}
                        </p>

                        {seg.aiAnalysis && seg.aiAnalysis.category !== "conversation" && (
                          <div className="mt-2 flex flex-wrap items-center gap-1.5">
                            <span className="rounded-full border border-zinc-200 bg-zinc-50 px-2 py-0.5 text-[10px] font-medium capitalize text-zinc-600 dark:border-white/10 dark:bg-white/5 dark:text-zinc-300">
                              {seg.aiAnalysis.category.replace(/_/g, " ")}
                            </span>
                            {seg.aiAnalysis.topic && (
                              <span className="rounded-full border border-zinc-200 bg-zinc-50 px-2 py-0.5 text-[10px] font-medium text-zinc-600 dark:border-white/10 dark:bg-white/5 dark:text-zinc-300">
                                {seg.aiAnalysis.topic}
                              </span>
                            )}
                            {seg.aiAnalysis.isFollowUp && (
                              <span className="rounded-full border border-sky-200 bg-sky-50 px-2 py-0.5 text-[10px] font-medium text-sky-700 dark:border-sky-400/30 dark:bg-sky-400/10 dark:text-sky-300">
                                Follow-up
                              </span>
                            )}
                            {seg.aiAnalysis.uncertain && (
                              <span className="rounded-full border border-amber-200 bg-amber-50 px-2 py-0.5 text-[10px] font-medium text-amber-700 dark:border-amber-400/30 dark:bg-amber-400/10 dark:text-amber-300">
                                Capture unclear — verify wording
                              </span>
                            )}
                          </div>
                        )}

                        {seg.aiHint && (
                          <div className="mt-3 border-t border-zinc-200/80 pt-3 dark:border-white/[0.06]">
                            <div className="flex items-center justify-between">
                              <span className="text-[11px] font-medium text-zinc-500 dark:text-zinc-400">
                                Suggested Response (First Person)
                              </span>
                              <div className="flex items-center gap-2">
                                <button
                                  type="button"
                                  onClick={() => {
                                    navigator.clipboard
                                      .writeText(cleanFirstPersonAnswer(seg.aiHint))
                                      .then(() => showToast("info", "Copied."))
                                      .catch(() => null);
                                  }}
                                  className="inline-flex items-center gap-1 text-[11px] text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-white"
                                >
                                  <Copy className="h-3 w-3" /> Copy
                                </button>
                              </div>
                            </div>
                            <p className="mt-1 text-xs leading-relaxed text-zinc-900 dark:text-white">
                              {cleanFirstPersonAnswer(seg.aiHint)}
                            </p>

                            {seg.aiAnalysis?.detailedExplanation && (
                              <details className="mt-2.5 text-xs">
                                <summary className="cursor-pointer font-medium text-zinc-500 dark:text-zinc-400">
                                  Why this answer — detailed explanation
                                </summary>
                                <p className="mt-1 leading-relaxed text-zinc-600 dark:text-zinc-300">
                                  {cleanDisplayText(seg.aiAnalysis.detailedExplanation)}
                                </p>
                              </details>
                            )}

                            {seg.aiAnalysis &&
                              seg.aiAnalysis.supportingExperience.length > 0 && (
                                <div className="mt-2.5 text-xs">
                                  <p className="font-medium text-zinc-500 dark:text-zinc-400">
                                    Supporting experience
                                  </p>
                                  <ul className="mt-1 space-y-1">
                                    {seg.aiAnalysis.supportingExperience.map((exp, i) => (
                                      <li
                                        key={`${exp.organization}-${i}`}
                                        className="leading-relaxed text-zinc-600 dark:text-zinc-300"
                                      >
                                        <span className="font-semibold text-zinc-800 dark:text-zinc-200">
                                          {exp.organization}
                                        </span>
                                        {exp.responsibilities.length > 0 &&
                                          ` — ${exp.responsibilities.join("; ")}`}
                                        {exp.technologies.length > 0 &&
                                          ` (${exp.technologies.join(", ")})`}
                                      </li>
                                    ))}
                                  </ul>
                                </div>
                              )}

                            {seg.aiAnalysis && seg.aiAnalysis.possibleFollowUps.length > 0 && (
                              <div className="mt-2.5 text-xs">
                                <p className="font-medium text-zinc-500 dark:text-zinc-400">
                                  Possible follow-up questions
                                </p>
                                <div className="mt-1 space-y-1.5">
                                  {seg.aiAnalysis.possibleFollowUps.map((fu, i) => (
                                    <div
                                      key={i}
                                      className="flex items-start justify-between gap-2"
                                    >
                                      <div className="leading-relaxed text-zinc-600 dark:text-zinc-300">
                                        <p className="font-medium text-zinc-700 dark:text-zinc-200">
                                          {fu.question}
                                        </p>
                                        {fu.suggestedResponse && <p>{fu.suggestedResponse}</p>}
                                      </div>
                                      {fu.suggestedResponse && (
                                        <button
                                          type="button"
                                          onClick={() => {
                                            navigator.clipboard
                                              .writeText(cleanFirstPersonAnswer(fu.suggestedResponse))
                                              .then(() => showToast("info", "Copied."))
                                              .catch(() => null);
                                          }}
                                          className="inline-flex shrink-0 items-center gap-1 text-[11px] text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-white"
                                        >
                                          <Copy className="h-3 w-3" /> Copy
                                        </button>
                                      )}
                                    </div>
                                  ))}
                                </div>
                              </div>
                            )}

                            <div className="mt-3 flex items-center gap-2">
                              <button
                                type="button"
                                disabled={regeneratingSegmentId === seg.id}
                                onClick={() => void handleRegenerateSegment(seg, "shorter")}
                                className="inline-flex items-center gap-1 rounded-md border border-zinc-200 px-2 py-1 text-[11px] font-medium text-zinc-600 transition hover:bg-zinc-50 disabled:opacity-50 dark:border-white/10 dark:text-zinc-300 dark:hover:bg-white/5"
                              >
                                {regeneratingSegmentId === seg.id ? (
                                  <Loader2 className="h-3 w-3 animate-spin" />
                                ) : null}
                                Shorter
                              </button>
                              <button
                                type="button"
                                disabled={regeneratingSegmentId === seg.id}
                                onClick={() => void handleRegenerateSegment(seg, "detailed")}
                                className="inline-flex items-center gap-1 rounded-md border border-zinc-200 px-2 py-1 text-[11px] font-medium text-zinc-600 transition hover:bg-zinc-50 disabled:opacity-50 dark:border-white/10 dark:text-zinc-300 dark:hover:bg-white/5"
                              >
                                More detailed
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    ))
                  )}

                  {selected.status !== "completed" && (
                    <form
                      onSubmit={(e) => {
                        e.preventDefault();
                        if (!manualInput.trim()) return;
                        sendTranscriptSegment(selected.id, manualInput.trim(), "Interviewer");
                        setManualInput("");
                      }}
                      className="flex items-center gap-2 pt-2"
                    >
                      <input
                        type="text"
                        value={manualInput}
                        onChange={(e) => setManualInput(e.target.value)}
                        placeholder="Add a question or transcript line..."
                        className="studio-input h-9 flex-1 rounded-lg px-3 text-xs"
                      />
                      <button
                        type="submit"
                        disabled={!manualInput.trim()}
                        className="btn-ivory inline-flex h-9 items-center gap-1.5 rounded-lg px-3.5 text-xs"
                      >
                        <Send className="h-3.5 w-3.5" /> Add
                      </button>
                    </form>
                  )}
                </div>
              )}

              {/* TAB: ANALYTICS */}
              {activeTab === "analytics" && (
                <div className="mx-auto max-w-3xl space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h3 className="text-sm font-semibold text-zinc-900 dark:text-white">
                        Interview Analytics
                      </h3>
                      <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
                        Measured from your recorded sessions. Recommendations are rule-based heuristics over those counts — not model judgments.
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      <select
                        value={analyticsDays}
                        onChange={(e) => setAnalyticsDays(Number(e.target.value))}
                        className="studio-input h-8 rounded-lg px-2 text-xs"
                      >
                        <option value={7}>Last 7 days</option>
                        <option value={30}>Last 30 days</option>
                        <option value={90}>Last 90 days</option>
                        <option value={365}>Last year</option>
                      </select>
                      <button
                        type="button"
                        disabled={analyticsLoading}
                        onClick={() => void loadAnalytics()}
                        className="btn-ivory inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-xs"
                      >
                        {analyticsLoading ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <RefreshCw className="h-3.5 w-3.5" />
                        )}
                        Refresh
                      </button>
                    </div>
                  </div>

                  {analyticsLoading && !analyticsData ? (
                    <p className="py-8 text-center text-xs text-zinc-500">Loading analytics…</p>
                  ) : analyticsData && analyticsData.measured.sessions > 0 ? (
                    <>
                      <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
                        {[
                          { label: "Sessions", value: analyticsData.measured.sessions },
                          { label: "Questions", value: analyticsData.measured.questions },
                          {
                            label: "Follow-up rate",
                            value: `${Math.round(analyticsData.measured.followUpRate * 100)}%`,
                          },
                          {
                            label: "Unclear captures",
                            value: analyticsData.measured.uncertainCaptures,
                          },
                          {
                            label: "Avg answer length",
                            value: `${analyticsData.measured.avgAnswerLengthChars} chars`,
                          },
                        ].map((stat) => (
                          <div
                            key={stat.label}
                            className="rounded-xl border border-zinc-200/80 bg-white p-3 dark:border-white/[0.07] dark:bg-[#131926]"
                          >
                            <p className="text-[10px] font-semibold uppercase tracking-wide text-zinc-400">
                              {stat.label}
                            </p>
                            <p className="mt-1 text-lg font-semibold text-zinc-900 dark:text-white">
                              {stat.value}
                            </p>
                          </div>
                        ))}
                      </div>

                      {analyticsData.categories.length > 0 && (
                        <div className="rounded-xl border border-zinc-200/80 bg-white p-4 dark:border-white/[0.07] dark:bg-[#131926]">
                          <p className="text-xs font-semibold text-zinc-900 dark:text-white">
                            Question categories
                          </p>
                          <div className="mt-2 space-y-1.5">
                            {analyticsData.categories.map((cat) => {
                              const max = Math.max(
                                1,
                                ...analyticsData.categories.map((c) => c.count)
                              );
                              return (
                                <div key={cat.category} className="flex items-center gap-2 text-xs">
                                  <span className="w-36 shrink-0 capitalize text-zinc-500 dark:text-zinc-400">
                                    {cat.category.replace(/_/g, " ")}
                                  </span>
                                  <div className="h-2 flex-1 overflow-hidden rounded-full bg-zinc-100 dark:bg-white/5">
                                    <div
                                      className="h-full rounded-full bg-sky-500"
                                      style={{ width: `${Math.max(4, (cat.count / max) * 100)}%` }}
                                    />
                                  </div>
                                  <span className="w-8 shrink-0 text-right font-medium text-zinc-700 dark:text-zinc-200">
                                    {cat.count}
                                  </span>
                                </div>
                              );
                            })}
                          </div>
                          {analyticsData.topics.length > 0 && (
                            <div className="mt-3 flex flex-wrap gap-1.5">
                              {analyticsData.topics.map((t) => (
                                <span
                                  key={t.topic}
                                  className="rounded-full border border-zinc-200 px-2 py-0.5 text-[10px] font-medium text-zinc-600 dark:border-white/10 dark:text-zinc-300"
                                >
                                  {t.topic} · {t.count}
                                </span>
                              ))}
                            </div>
                          )}
                        </div>
                      )}

                      {analyticsData.weeklyTrend.length > 0 && (
                        <div className="rounded-xl border border-zinc-200/80 bg-white p-4 dark:border-white/[0.07] dark:bg-[#131926]">
                          <p className="text-xs font-semibold text-zinc-900 dark:text-white">
                            Weekly questions
                          </p>
                          <div className="mt-2 flex items-end gap-2">
                            {analyticsData.weeklyTrend.map((w) => {
                              const max = Math.max(
                                1,
                                ...analyticsData.weeklyTrend.map((x) => x.questions)
                              );
                              return (
                                <div key={w.period} className="flex flex-1 flex-col items-center gap-1">
                                  <span className="text-[10px] font-medium text-zinc-500">{w.questions}</span>
                                  <div
                                    className="w-full rounded-t bg-emerald-500/80"
                                    style={{
                                      height: `${Math.max(6, (w.questions / max) * 72)}px`,
                                    }}
                                  />
                                  <span className="text-[9px] text-zinc-400">
                                    {w.period.slice(5)}
                                  </span>
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      )}

                      {analyticsData.weakAreas.length > 0 && (
                        <div className="rounded-xl border border-amber-200 bg-amber-50 p-4 text-xs dark:border-amber-400/20 dark:bg-amber-400/5">
                          <p className="font-semibold text-amber-700 dark:text-amber-300">
                            Weak areas (repeated unclear captures)
                          </p>
                          <ul className="mt-1.5 space-y-1 text-amber-800 dark:text-amber-200/80">
                            {analyticsData.weakAreas.map((area) => (
                              <li key={`${area.kind}-${area.area}`}>
                                “{area.area}” — {area.uncertainCaptures} unclear of{" "}
                                {area.questionCount} questions ({area.kind})
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}

                      <div className="rounded-xl border border-zinc-200/80 bg-white p-4 dark:border-white/[0.07] dark:bg-[#131926]">
                        <p className="text-xs font-semibold text-zinc-900 dark:text-white">
                          Practice recommendations
                        </p>
                        <ul className="mt-1.5 space-y-1.5 text-xs leading-relaxed text-zinc-600 dark:text-zinc-300">
                          {analyticsData.recommendations.map((rec, i) => (
                            <li key={i} className="flex items-start gap-2">
                              <span className="mt-0.5 shrink-0 rounded-full border border-zinc-200 px-1.5 py-px text-[9px] font-semibold uppercase text-zinc-400 dark:border-white/10">
                                {rec.source.replace(/_/g, " ")}
                              </span>
                              <span>{rec.text}</span>
                            </li>
                          ))}
                        </ul>
                      </div>

                      <div className="rounded-xl border border-zinc-200/80 bg-white p-4 dark:border-white/[0.07] dark:bg-[#131926]">
                        <p className="text-xs font-semibold text-zinc-900 dark:text-white">
                          Recent sessions
                        </p>
                        <div className="mt-2 space-y-1.5">
                          {analyticsData.sessions.map((s) => (
                            <div
                              key={s.id}
                              className="flex items-center justify-between gap-2 text-xs text-zinc-600 dark:text-zinc-300"
                            >
                              <span className="min-w-0 truncate font-medium text-zinc-800 dark:text-zinc-100">
                                {s.title}
                              </span>
                              <span className="shrink-0 text-zinc-400">
                                {new Date(s.startedAt).toLocaleDateString()} · {s.questionCount}{" "}
                                questions
                              </span>
                            </div>
                          ))}
                        </div>
                      </div>
                    </>
                  ) : (
                    <div className="rounded-xl border border-zinc-200/80 bg-white px-5 py-10 text-center dark:border-white/[0.06] dark:bg-[#131926]">
                      <p className="text-xs font-semibold text-zinc-800 dark:text-zinc-200">
                        No sessions in this range yet
                      </p>
                      <p className="mt-1 text-xs text-zinc-500 dark:text-zinc-400">
                        Start a listening session above — questions you capture will appear here as measured analytics.
                      </p>
                    </div>
                  )}
                </div>
              )}

              {/* TAB 2: NOTES & DOCUMENT */}
              {activeTab === "notes" && (
                <div className="mx-auto max-w-3xl space-y-4">
                  <div className="rounded-xl border border-zinc-200/80 bg-white p-4 shadow-xs dark:border-white/[0.08] dark:bg-[#131926]">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h3 className="text-xs font-semibold text-zinc-900 dark:text-white">Meeting Notes</h3>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => updateCurrentNotes("")}
                          className="h-7 rounded-lg border border-zinc-200 px-2.5 text-[11px] text-zinc-500 hover:text-rose-500 dark:border-white/[0.08] dark:text-zinc-400 dark:hover:text-rose-400"
                        >
                          Clear
                        </button>
                        <button
                          type="button"
                          disabled={savingNotes}
                          onClick={handleSaveNotes}
                          className="inline-flex h-7 items-center gap-1 rounded-lg border border-zinc-200 bg-zinc-100 px-3 text-[11px] font-medium text-zinc-800 hover:bg-zinc-200 dark:border-white/[0.12] dark:bg-[#182032] dark:text-white"
                        >
                          {savingNotes ? (
                            <Loader2 className="h-3 w-3 animate-spin" />
                          ) : (
                            <Save className="h-3 w-3" />
                          )}
                          Save Notes
                        </button>
                        <button
                          type="button"
                          disabled={generatingDoc}
                          onClick={handleGenerateDocument}
                          className="btn-ivory inline-flex h-7 items-center gap-1 rounded-lg px-3 text-[11px]"
                        >
                          {generatingDoc ? (
                            <Loader2 className="h-3 w-3 animate-spin" />
                          ) : (
                            <FileText className="h-3 w-3" />
                          )}
                          Generate Document
                        </button>
                      </div>
                    </div>
                    <textarea
                      rows={8}
                      value={currentNotes}
                      onChange={(e) => updateCurrentNotes(e.target.value)}
                      placeholder="Write meeting notes or key decisions here..."
                      className="studio-input mt-3 w-full rounded-lg p-3 text-xs leading-relaxed"
                    />
                  </div>

                  {generatedDocText && (
                    <div className="rounded-xl border border-zinc-200/80 bg-white p-4 shadow-xs dark:border-white/[0.08] dark:bg-[#131926]">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-semibold text-zinc-900 dark:text-white">
                          Generated Document ({generatedDocFilename})
                        </span>
                        <button
                          type="button"
                          onClick={() => setRoute("files")}
                          className="text-xs text-zinc-600 underline hover:text-zinc-950 dark:text-zinc-300 dark:hover:text-white"
                        >
                          View in Library
                        </button>
                      </div>
                      <pre className="mt-2.5 max-h-64 overflow-y-auto whitespace-pre-wrap rounded-lg border border-zinc-200 bg-zinc-50 p-3 font-sans text-xs leading-relaxed text-zinc-800 dark:border-white/[0.06] dark:bg-[#0D121C] dark:text-zinc-200">
                        {generatedDocText}
                      </pre>
                    </div>
                  )}
                </div>
              )}

              {/* TAB 3: AUDIO & RECORDINGS */}
              {activeTab === "audio" && (
                <div className="mx-auto max-w-3xl space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-zinc-200/80 bg-white p-4 shadow-xs dark:border-white/[0.08] dark:bg-[#131926]">
                    <div>
                      <h3 className="text-xs font-semibold text-zinc-900 dark:text-white">Audio Recordings &amp; Exports</h3>
                      <p className="mt-0.5 text-[11px] text-zinc-500 dark:text-zinc-400">
                        Record live session audio or convert this meeting into an audio file.
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() =>
                          isRecordingAudio ? stopLiveRecording() : startLiveRecording(selected)
                        }
                        className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-zinc-200 bg-zinc-100 px-3 text-xs text-zinc-800 hover:bg-zinc-200 dark:border-white/[0.1] dark:bg-[#182032] dark:text-white"
                      >
                        <Radio className="h-3.5 w-3.5 text-rose-500 dark:text-rose-400" />
                        {isRecordingAudio ? "Stop Recording" : "Record Session"}
                      </button>
                      <button
                        type="button"
                        disabled={convertingAudio}
                        onClick={handleConvertMeetingToAudioAndExport}
                        className="btn-ivory inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-xs"
                      >
                        {convertingAudio ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Headphones className="h-3.5 w-3.5" />
                        )}
                        Export Audio
                      </button>
                    </div>
                  </div>

                  {savedAudioClips.length === 0 ? (
                    <div className="rounded-xl border border-zinc-200/80 bg-white py-10 text-center text-xs text-zinc-500 shadow-xs dark:border-white/[0.06] dark:bg-[#131926]">
                      No audio files recorded or exported yet.
                    </div>
                  ) : (
                    savedAudioClips.map((clip) => (
                      <div
                        key={clip.id}
                        className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-zinc-200/80 bg-white px-4 py-3 shadow-xs dark:border-white/[0.08] dark:bg-[#131926]"
                      >
                        <div className="min-w-0">
                          <p className="truncate text-xs font-medium text-zinc-900 dark:text-white">{clip.title}</p>
                          <p className="text-[11px] text-zinc-500">
                            {new Date(clip.createdAt).toLocaleTimeString()}
                          </p>
                        </div>
                        {clip.kind === "video_recording" || clip.mimeType?.startsWith("video/") ? (
                          <video
                            controls
                            src={clip.url}
                            className="max-h-36 max-w-[280px] rounded-lg bg-black/60 object-contain shadow-inner"
                          />
                        ) : (
                          <audio controls src={clip.url} className="h-8 max-w-[240px]" />
                        )}
                        <div className="flex items-center gap-1.5">
                          <a
                            href={clip.url}
                            download={`${clip.title.replace(/\s+/g, "-")}.${
                              clip.mimeType.includes("wav")
                                ? "wav"
                                : clip.mimeType.includes("webm")
                                  ? "webm"
                                  : "mp3"
                            }`}
                            className="inline-flex h-7 items-center gap-1 rounded-lg border border-zinc-200 px-2.5 text-[11px] text-zinc-700 hover:bg-zinc-100 dark:border-white/[0.1] dark:text-zinc-200 dark:hover:bg-white/[0.06]"
                          >
                            <Download className="h-3 w-3" /> Download
                          </a>
                          <button
                            type="button"
                            onClick={() => handleSaveRecordingToLibrary(clip)}
                            className="inline-flex h-7 items-center gap-1 rounded-lg border border-zinc-200 px-2.5 text-[11px] text-zinc-700 hover:bg-zinc-100 dark:border-white/[0.1] dark:text-zinc-200 dark:hover:bg-white/[0.06]"
                          >
                            <Save className="h-3 w-3" /> Save to Library
                          </button>
                          <button
                            type="button"
                            onClick={() =>
                              setSavedAudioClips((prev) => prev.filter((c) => c.id !== clip.id))
                            }
                            className="rounded-lg p-1.5 text-zinc-500 hover:bg-rose-500/15 hover:text-rose-400"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>
                    ))
                  )}
                </div>
              )}

              {/* TAB 4: CALENDAR & AUTO-JOIN */}
              {activeTab === "calendar" && (
                <div className="mx-auto grid max-w-3xl gap-4 sm:grid-cols-2">
                  <div className="rounded-xl border border-zinc-200/80 bg-white p-4 shadow-xs dark:border-white/[0.08] dark:bg-[#131926]">
                    <div className="flex items-center justify-between">
                      <h3 className="text-xs font-semibold text-zinc-900 dark:text-white">Calendar Integration</h3>
                      <span className="text-[11px] text-zinc-500 dark:text-zinc-400">
                        {calendarConnected ? "Connected" : "Not connected"}
                      </span>
                    </div>

                    <div className="mt-3 flex items-center gap-2">
                      <select
                        value={calendarProvider}
                        onChange={(e) =>
                          setCalendarProvider(e.target.value as typeof calendarProvider)
                        }
                        className="studio-input h-8 flex-1 rounded-lg px-2.5 text-xs"
                      >
                        <option value="Google Calendar">Google Calendar</option>
                        <option value="iCloud Calendar">iCloud Calendar</option>
                        <option value="Outlook Calendar">Outlook Calendar</option>
                      </select>
                      <button
                        type="button"
                        onClick={handleConnectCalendar}
                        className="inline-flex h-8 items-center rounded-lg border border-zinc-200 bg-zinc-100 px-3 text-xs font-medium text-zinc-800 hover:bg-zinc-200 dark:border-white/[0.12] dark:bg-[#182032] dark:text-white"
                      >
                        {calendarConnected ? "Sync" : "Connect"}
                      </button>
                    </div>

                    <form onSubmit={handleScheduleCalendarMeeting} className="mt-4 space-y-2.5">
                      <input
                        type="text"
                        required
                        value={calTitle}
                        onChange={(e) => setCalTitle(e.target.value)}
                        placeholder="Meeting title..."
                        className="studio-input h-8 w-full rounded-lg px-2.5 text-xs"
                      />
                      <input
                        type="datetime-local"
                        required
                        value={calDateTime}
                        onChange={(e) => setCalDateTime(e.target.value)}
                        className="studio-input h-8 w-full rounded-lg px-2.5 text-xs"
                      />
                      <input
                        type="text"
                        value={calUrl}
                        onChange={(e) => setCalUrl(e.target.value)}
                        placeholder="Meeting URL (optional)..."
                        className="studio-input h-8 w-full rounded-lg px-2.5 text-xs"
                      />
                      <label className="flex cursor-pointer items-center gap-2 pt-1 text-xs text-zinc-700 dark:text-zinc-300">
                        <input
                          type="checkbox"
                          checked={calAutoJoin}
                          onChange={(e) => setCalAutoJoin(e.target.checked)}
                          className="h-3.5 w-3.5"
                        />
                        <span>Notify, auto-join, record &amp; take notes</span>
                      </label>
                      <button
                        type="submit"
                        className="btn-ivory inline-flex h-8 w-full items-center justify-center gap-1.5 rounded-lg text-xs"
                      >
                        <Calendar className="h-3.5 w-3.5" />
                        Schedule Meeting
                      </button>
                    </form>
                  </div>

                  <div className="rounded-xl border border-zinc-200/80 bg-white p-4 shadow-xs dark:border-white/[0.08] dark:bg-[#131926]">
                    <div className="flex items-center justify-between">
                      <h3 className="text-xs font-semibold text-zinc-900 dark:text-white">Upcoming Scheduled Meetings</h3>
                      <button
                        type="button"
                        disabled={syncingCalendar}
                        onClick={fetchConnectedCalendarMeetings}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-zinc-200 bg-zinc-100 px-2.5 py-1 text-[11px] font-medium text-zinc-700 hover:bg-zinc-200 dark:border-white/[0.1] dark:bg-[#182032] dark:text-zinc-300 dark:hover:text-white disabled:opacity-50"
                      >
                        <RotateCw
                          className={`h-3 w-3 ${syncingCalendar ? "animate-spin text-[#00D4FF]" : ""}`}
                        />
                        <span>{syncingCalendar ? "Syncing..." : "Sync Calendar"}</span>
                      </button>
                    </div>
                    <div className="mt-3 space-y-2">
                      {scheduledMeetings.length === 0 ? (
                        <p className="py-8 text-center text-xs text-zinc-500">
                          No upcoming meetings scheduled.
                        </p>
                      ) : (
                        scheduledMeetings.map((item) => (
                          <div
                            key={item.id}
                            className="rounded-lg border border-zinc-200/80 bg-zinc-50 p-3 shadow-xs dark:border-white/[0.07] dark:bg-[#171E2E]"
                          >
                            <div className="flex items-start justify-between gap-2">
                              <div>
                                <p className="text-xs font-medium text-zinc-900 dark:text-white">{item.title}</p>
                                <p className="mt-0.5 text-[11px] text-zinc-500 dark:text-zinc-400">
                                  {new Date(item.scheduledAt).toLocaleString([], {
                                    dateStyle: "medium",
                                    timeStyle: "short",
                                  })}
                                </p>
                              </div>
                              <button
                                type="button"
                                onClick={() => handleDeleteCalendarMeeting(item.id)}
                                className="rounded p-1 text-zinc-500 hover:text-rose-400"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            </div>
                            <div className="mt-2 flex items-center justify-between">
                              <span className="text-[10px] text-zinc-500 dark:text-zinc-400">
                                {item.autoJoinAndRecord ? "Auto-Join & Record" : "Alert Only"}
                              </span>
                              <button
                                type="button"
                                onClick={() => handleTriggerScheduledMeetingNow(item)}
                                className="inline-flex h-6 items-center gap-1 rounded border border-zinc-200 bg-white px-2 text-[10px] text-zinc-800 hover:bg-zinc-100 dark:border-white/[0.1] dark:bg-transparent dark:text-white dark:hover:bg-white/[0.06]"
                              >
                                <Play className="h-2.5 w-2.5 fill-current" /> Start Now
                              </button>
                            </div>
                          </div>
                        ))
                      )}
                    </div>
                  </div>
                </div>
              )}
            </div>
          </div>
        )}
      </section>

      {/* ============================================================
          MOVABLE STEALTH ANSWER CARD MODAL
          - Only renders when explicitly enabled by the user (showStealthCard === true)
          - Smooth 360° pointer dragging in ANY direction across the entire viewport
          - Resizable to any width & height via bottom-right resize handle or expand button
          ============================================================ */}
      {showStealthCard && selected && (
        <div
          style={{
            left: `${cardPos.x}px`,
            top: `${cardPos.y}px`,
            width: stealthCardMinimized ? "320px" : `${cardSize.width}px`,
            height: stealthCardMinimized ? "auto" : `${cardSize.height}px`,
          }}
          className="fixed z-50 flex flex-col justify-between rounded-2xl border border-zinc-200 bg-white/95 p-4 shadow-[0_20px_60px_rgba(0,0,0,0.18)] backdrop-blur-xl dark:border-white/[0.16] dark:bg-[#101624]/95 dark:shadow-[0_20px_60px_rgba(0,0,0,0.65)]"
        >
          {/* 360° Free-Drag Header Bar */}
          <div
            onPointerDown={handleCardPointerDown}
            onPointerMove={handleCardPointerMove}
            onPointerUp={handleCardPointerUp}
            onPointerCancel={handleCardPointerUp}
            title="Drag to move anywhere in any direction"
            className="flex cursor-move items-center justify-between gap-2 border-b border-zinc-200 pb-2.5 select-none touch-none dark:border-white/[0.08]"
          >
            <div className="flex items-center gap-2">
              <GripHorizontal className="h-4 w-4 shrink-0 text-zinc-400" />
              <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-zinc-900 dark:text-white">
                <Shield className="h-3.5 w-3.5 text-emerald-500 dark:text-emerald-400" />
                Stealth Response Card
              </span>
              <span className="text-[10px] text-zinc-500">Screen-Share Protected</span>
            </div>

            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={toggleExternalStealthCardWindow}
                title="Float outside browser on device background"
                className="rounded-lg p-1.5 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-white"
              >
                <PictureInPicture2 className="h-3.5 w-3.5" />
              </button>
              {!stealthCardMinimized && (
                <button
                  type="button"
                  onClick={() =>
                    setCardSize((cur) =>
                      cur.width < 720
                        ? { width: 780, height: 420 }
                        : { width: 620, height: 320 }
                    )
                  }
                  title="Toggle Large / XL size"
                  className="rounded-lg p-1.5 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-white"
                >
                  <Maximize2 className="h-3.5 w-3.5" />
                </button>
              )}
              <button
                type="button"
                onClick={() => setStealthCardMinimized((v) => !v)}
                title={stealthCardMinimized ? "Expand" : "Minimize"}
                className="rounded-lg p-1.5 text-zinc-500 hover:bg-zinc-100 hover:text-zinc-900 dark:text-zinc-400 dark:hover:bg-white/[0.08] dark:hover:text-white"
              >
                <Minimize2 className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                onClick={() => setShowStealthCard(false)}
                title="Close Stealth Card"
                className="rounded-lg p-1.5 text-zinc-500 hover:bg-rose-500/15 hover:text-rose-500 dark:text-zinc-400 dark:hover:bg-rose-500/15 dark:hover:text-rose-400"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          {!stealthCardMinimized && (
            <div className="mt-3 flex flex-1 flex-col gap-3 overflow-hidden">
              {/* Caught Question */}
              <div className="shrink-0 rounded-xl border border-zinc-200 bg-zinc-50 px-3.5 py-2.5 dark:border-white/[0.08] dark:bg-[#0F1522]">
                <p className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
                  Question ({isListening ? "Listening Live" : "Ready"})
                  {isGeneratingAnswer && (
                    <span className="normal-case text-sky-500"> · Generating answer…</span>
                  )}
                  {!isGeneratingAnswer &&
                    latestAnsweredSegment?.aiAnalysis &&
                    latestAnsweredSegment.aiAnalysis.category !== "conversation" && (
                      <span className="normal-case text-zinc-400">
                        {" "}
                        · {latestAnsweredSegment.aiAnalysis.category.replace(/_/g, " ")}
                        {latestAnsweredSegment.aiAnalysis.topic
                          ? ` / ${latestAnsweredSegment.aiAnalysis.topic}`
                          : ""}
                        {latestAnsweredSegment.aiAnalysis.isFollowUp ? " · follow-up" : ""}
                      </span>
                    )}
                </p>
                <p className="mt-1 line-clamp-2 text-sm text-zinc-900 dark:text-zinc-100">
                  {liveCaption ||
                    (latestSegment
                      ? cleanDisplayText(latestSegment.content)
                      : "Waiting for incoming question...")}
                </p>
              </div>

              {/* First-Person Suggested Response */}
              <div className="flex flex-1 flex-col overflow-hidden rounded-xl border border-zinc-200 bg-zinc-100/70 px-4 py-3 dark:border-white/[0.12] dark:bg-[#131B2C]">
                <div className="flex shrink-0 items-center justify-between">
                  <div className="flex items-center gap-2">
                    <p className="text-[10px] font-semibold uppercase tracking-wider text-zinc-500 dark:text-zinc-400">
                      Your Answer (First Person)
                    </p>
                    <span className="text-[9px] font-medium text-zinc-400 dark:text-zinc-500">
                      Auto-updates with each new question
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    {latestAnsweredSegment?.aiHint && (
                      <button
                        type="button"
                        onClick={() => {
                          navigator.clipboard
                            .writeText(cleanFirstPersonAnswer(latestAnsweredSegment.aiHint))
                            .then(() => showToast("info", "Copied."))
                            .catch(() => null);
                        }}
                        className="inline-flex items-center gap-1 text-[11px] text-zinc-600 hover:text-zinc-900 dark:text-zinc-300 dark:hover:text-white"
                      >
                        <Copy className="h-3 w-3" /> Copy
                      </button>
                    )}
                  </div>
                </div>
                <div className="mt-1.5 flex-1 overflow-y-auto pr-1 text-[15px] leading-relaxed text-zinc-900 dark:text-white">
                  {latestAnsweredSegment?.aiHint
                    ? cleanFirstPersonAnswer(latestAnsweredSegment.aiHint)
                    : "Your personalized first-person response will appear here as soon as a question is caught."}
                </div>
              </div>
            </div>
          )}

          {/* Smooth Corner Resize Handle */}
          {!stealthCardMinimized && (
            <div
              onPointerDown={handleResizePointerDown}
              onPointerMove={handleResizePointerMove}
              onPointerUp={handleResizePointerUp}
              onPointerCancel={handleResizePointerUp}
              title="Drag corner to resize"
              className="absolute right-1.5 bottom-1.5 flex h-5 w-5 cursor-nwse-resize items-end justify-end p-0.5 text-zinc-500 select-none touch-none hover:text-white"
            >
              <svg width="10" height="10" viewBox="0 0 10 10" fill="none">
                <path
                  d="M9 1L1 9M9 5L5 9M9 8.5L8.5 9"
                  stroke="currentColor"
                  strokeWidth="1.4"
                  strokeLinecap="round"
                />
              </svg>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
