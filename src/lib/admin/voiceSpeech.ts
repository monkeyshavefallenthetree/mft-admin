/**
 * Egyptian Arabic (مصري) + Standard Arabic + English Voice Engine for MFT Admin Super AI.
 * Zero external npm dependencies — pure testable helpers + WebAudio VAD / MediaRecorder /
 * Server Neural TTS (`<audio>` via `/api/ai/admin/tts`) + hardened Browser speechSynthesis fallback.
 */

import type { AdminAiDialect } from "@/lib/admin/adminAiTypes";

export interface SpeechVoiceLike {
  name: string;
  lang: string;
  default?: boolean;
  localService?: boolean;
}

const EGYPTIAN_SPEECH_CUES =
  /(عايز|عاوز|اعمللي|اعملي|طلعلي|طلع|شوفلي|وريني|قولي|ابعتلي|ابعت|اسند|ضيف|دلوقتي|معلش|بكرة|بكره|النهارده|النهاردة|مين|كام|ازاي|إزاي|عشان|علشان|تاسك|تاسكات|الاكونت|الأكونت|المرتبات|الاتنين|تمام|يلا|حاضر|مظبوط)/;

export function detectDialectFromText(text: string): AdminAiDialect {
  if (!text) return "en-US";
  if (EGYPTIAN_SPEECH_CUES.test(text)) return "ar-EG";
  if (/[\u0600-\u06FF]/.test(text)) return "ar-SA";
  return "en-US";
}

/**
 * Strips fenced code blocks, markdown formatting, raw URLs, `[id:...]`, and excessive emojis
 * so Arabic / Egyptian / English TTS reads responses cleanly and naturally.
 */
export function sanitizeTextForSpeech(markdown: string): string {
  if (!markdown) return "";
  let s = markdown;
  // Remove fenced code blocks completely (including ```mft-actions ... ```)
  s = s.replace(/```[\s\S]*?```/g, " ");
  // Remove inline [id:...] or [in_my_workspace] technical tags
  s = s.replace(/\[(?:id|workerId|in_my_workspace|studio)[^\]]*\]/gi, " ");
  // Convert markdown links [label](url) -> label
  s = s.replace(/\[([^\]]+)\]\((?:https?:\/\/|\/)[^)]+\)/g, "$1");
  // Remove raw URLs
  s = s.replace(/https?:\/\/\S+/g, " ");
  // Strip inline code backticks & markdown emphasis/headings/bullets/tables
  s = s.replace(/`([^`]+)`/g, "$1");
  s = s.replace(/^\s*#{1,6}\s+/gm, "");
  s = s.replace(/^\s*[-*•]+\s+/gm, "");
  s = s.replace(/\|/g, " ");
  s = s.replace(/[*_~>]+/g, " ");
  // Strip common emoji & pictographs so TTS doesn't read "warning sign emoji"
  s = s.replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, " ");
  // Collapse whitespace
  s = s.replace(/\s+/g, " ").trim();
  return s.slice(0, 1_200);
}

/**
 * Splits speech text into natural sentence/clause chunks <= `maxLen` (default 180 chars)
 * to defeat Chromium's 15-second `speechSynthesis` freeze bug on long Arabic responses.
 */
export function chunkTextForSpeech(text: string, maxLen = 180): string[] {
  const limit = Math.max(40, Math.floor(maxLen));
  const cleaned = (text || "").replace(/\s+/g, " ").trim();
  if (!cleaned) return [];
  if (cleaned.length <= limit) return [cleaned];

  // Split into sentence-like segments keeping punctuation attached
  const rawSegments = cleaned
    .split(/(?<=[.!?؟؛\n])\s+|(?<=[،,])\s+(?=.{20,})/)
    .map((s) => s.trim())
    .filter(Boolean);

  const chunks: string[] = [];
  let current = "";

  const pushPiece = (piece: string) => {
    const trimmed = piece.trim();
    if (!trimmed) return;
    if (trimmed.length <= limit) {
      if (!current) {
        current = trimmed;
      } else if (current.length + 1 + trimmed.length <= limit) {
        current = `${current} ${trimmed}`;
      } else {
        chunks.push(current);
        current = trimmed;
      }
      return;
    }

    // Flush current before breaking an oversized sentence by words
    if (current) {
      chunks.push(current);
      current = "";
    }
    const words = trimmed.split(/\s+/);
    let buf = "";
    for (const word of words) {
      if (word.length > limit) {
        if (buf) {
          chunks.push(buf);
          buf = "";
        }
        for (let i = 0; i < word.length; i += limit) {
          chunks.push(word.slice(i, i + limit));
        }
        continue;
      }
      if (!buf) {
        buf = word;
      } else if (buf.length + 1 + word.length <= limit) {
        buf = `${buf} ${word}`;
      } else {
        chunks.push(buf);
        buf = word;
      }
    }
    if (buf) current = buf;
  };

  for (const seg of rawSegments) {
    pushPiece(seg);
  }
  if (current) chunks.push(current);

  return chunks;
}

/**
 * Ranks available SpeechSynthesis voices for the target dialect:
 * - `ar-EG`: prefers Egyptian Arabic voices (e.g. Microsoft Salma/Shakir, Google ar-EG) -> any `ar-*` -> null
 * - `ar-SA`: prefers `ar-SA` / natural Arabic -> any `ar-*` -> null
 * - `en-US`: prefers natural `en-US` / `en-GB` -> any `en-*` -> null
 */
export function pickBestVoice<T extends SpeechVoiceLike>(
  voices: readonly T[],
  dialect: AdminAiDialect,
): T | null {
  if (!Array.isArray(voices) || voices.length === 0) return null;
  const target = dialect.toLowerCase();
  const baseLang = target.split("-")[0];

  const scoreVoice = (v: T): number => {
    const lang = (v.lang || "").toLowerCase().replace(/_/g, "-");
    const name = (v.name || "").toLowerCase();
    let score = 0;

    if (lang === target) score += 100;
    else if (lang.startsWith(`${baseLang}-`) || lang === baseLang) score += 50;
    else return -1;

    if (target === "ar-eg") {
      if (lang === "ar-eg" || /egypt|salma|shakir|مصري|مصر/.test(name)) score += 60;
      if (/online|natural|neural|google/.test(name)) score += 20;
    } else if (target === "ar-sa") {
      if (lang === "ar-sa" || /zariyah|hamed|saudi/.test(name)) score += 40;
      if (/online|natural|neural|google/.test(name)) score += 20;
    } else if (target === "en-us") {
      if (lang === "en-us") score += 25;
      else if (lang === "en-gb") score += 15;
      if (/natural|neural|google|aria|guy|jenny|samantha/.test(name)) score += 20;
    }

    if (v.default) score += 5;
    return score;
  };

  let best: T | null = null;
  let bestScore = -1;
  for (const v of voices) {
    const sc = scoreVoice(v);
    if (sc > bestScore) {
      bestScore = sc;
      best = v;
    }
  }
  return best;
}

interface BrowserSpeechRecognitionAlternative {
  transcript: string;
}

interface BrowserSpeechRecognitionResult {
  isFinal: boolean;
  0: BrowserSpeechRecognitionAlternative;
}

interface BrowserSpeechRecognitionEvent {
  resultIndex: number;
  results: ArrayLike<BrowserSpeechRecognitionResult>;
}

interface BrowserSpeechRecognitionErrorEvent {
  error: string;
}

export interface BrowserSpeechRecognitionInstance {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  onresult: ((ev: BrowserSpeechRecognitionEvent) => void) | null;
  onerror: ((ev: BrowserSpeechRecognitionErrorEvent) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
}

type SpeechRecognitionCtor = new () => BrowserSpeechRecognitionInstance;

function getSpeechRecognitionCtor(): SpeechRecognitionCtor | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as {
    SpeechRecognition?: SpeechRecognitionCtor;
    webkitSpeechRecognition?: SpeechRecognitionCtor;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

function getAudioContextCtor(): (new () => AudioContext) | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as {
    AudioContext?: new () => AudioContext;
    webkitAudioContext?: new () => AudioContext;
  };
  return w.AudioContext ?? w.webkitAudioContext ?? null;
}

export function isBrowserSpeechRecognitionSupported(): boolean {
  return Boolean(getSpeechRecognitionCtor());
}

export function isMediaRecorderSupported(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof navigator !== "undefined" &&
    Boolean(navigator.mediaDevices?.getUserMedia) &&
    typeof MediaRecorder !== "undefined"
  );
}

export function isSpeechSynthesisSupported(): boolean {
  return typeof window !== "undefined" && "speechSynthesis" in window;
}

export function isAudioPlaybackSupported(): boolean {
  return typeof window !== "undefined" && (typeof Audio !== "undefined" || isSpeechSynthesisSupported());
}

/* ────────────────────── Active Playback State (Barge-In Safe) ────────────────────── */

let activeSpeakGen = 0;
let activeTtsAbort: AbortController | null = null;
let activeAudioEl: HTMLAudioElement | null = null;
let activeAudioUrl: string | null = null;
let activeSynthTimer: number | null = null;
let unlockedAudioCtx: AudioContext | null = null;

function cleanupActiveAudioElement(): void {
  if (activeAudioEl) {
    try {
      activeAudioEl.onplay = null;
      activeAudioEl.onplaying = null;
      activeAudioEl.onended = null;
      activeAudioEl.onerror = null;
      activeAudioEl.pause();
      activeAudioEl.src = "";
    } catch {
      /* ignore */
    }
    activeAudioEl = null;
  }
  if (activeAudioUrl) {
    try {
      URL.revokeObjectURL(activeAudioUrl);
    } catch {
      /* ignore */
    }
    activeAudioUrl = null;
  }
}

/** Gesture-unlock speechSynthesis on iOS Safari before async fetch completes. */
export function unlockSpeechSynthesis(): void {
  if (!isSpeechSynthesisSupported()) return;
  try {
    const synth = window.speechSynthesis;
    if (synth.paused) synth.resume();
    const u = new SpeechSynthesisUtterance("");
    u.volume = 0;
    synth.speak(u);
    synth.cancel();
  } catch {
    /* ignore */
  }
}

/**
 * Unlocks BOTH HTML5 `<audio>` / WebAudio playback AND `speechSynthesis` inside a user gesture
 * so async `/api/ai/admin/tts` WAV playback never trips iOS Safari or Chrome autoplay locks.
 */
export function unlockAudioPlayback(): void {
  unlockSpeechSynthesis();
  if (typeof window === "undefined") return;
  try {
    const AudioCtx = getAudioContextCtor();
    if (AudioCtx) {
      if (!unlockedAudioCtx || unlockedAudioCtx.state === "closed") {
        unlockedAudioCtx = new AudioCtx();
      }
      if (unlockedAudioCtx.state === "suspended") {
        void unlockedAudioCtx.resume().catch(() => {});
      }
      const silentBuf = unlockedAudioCtx.createBuffer(1, 1, 22_050);
      const src = unlockedAudioCtx.createBufferSource();
      src.buffer = silentBuf;
      src.connect(unlockedAudioCtx.destination);
      src.start(0);
    }
  } catch {
    /* ignore autoplay unlock errors */
  }
}

/**
 * Immediately stops ALL speech output (aborts in-flight neural TTS fetch, stops playing `<audio>`,
 * clears deferred browser speech timers, and cancels `speechSynthesis`) for instant barge-in.
 */
export function stopSpeaking(): void {
  activeSpeakGen += 1;
  if (activeTtsAbort) {
    try {
      activeTtsAbort.abort();
    } catch {
      /* ignore */
    }
    activeTtsAbort = null;
  }
  if (activeSynthTimer !== null && typeof window !== "undefined") {
    window.clearTimeout(activeSynthTimer);
    activeSynthTimer = null;
  }
  cleanupActiveAudioElement();
  if (isSpeechSynthesisSupported()) {
    try {
      window.speechSynthesis.cancel();
    } catch {
      /* ignore */
    }
  }
}

/**
 * Hardened Browser `speechSynthesis` player:
 * - Waits for `onvoiceschanged` when `getVoices()` is initially empty
 * - Defers `speak()` by 60ms after `cancel()` to avoid Chromium's silent drop race
 * - Splits text via `chunkTextForSpeech(clean, 180)` to defeat Chrome's 15s freeze bug
 * - Skips browser TTS cleanly if text is Arabic and OS has ZERO Arabic voices (avoids silent/garbled English voice!)
 */
export function speakTextWithBestVoice(params: {
  text: string;
  dialect: AdminAiDialect;
  rate?: number;
  onStart?: () => void;
  onEnd?: () => void;
  onError?: () => void;
}): boolean {
  if (!isSpeechSynthesisSupported()) {
    params.onEnd?.();
    return false;
  }
  const clean = sanitizeTextForSpeech(params.text);
  if (!clean) {
    params.onEnd?.();
    return false;
  }

  const hasArabic = /[\u0600-\u06FF]/.test(clean);
  const effectiveDialect: AdminAiDialect = hasArabic
    ? params.dialect === "en-US"
      ? detectDialectFromText(clean)
      : params.dialect
    : "en-US";

  stopSpeaking();
  const myGen = activeSpeakGen;

  try {
    const synth = window.speechSynthesis;

    const startChunkedPlayback = () => {
      if (myGen !== activeSpeakGen) return;
      const voices = synth.getVoices();
      const picked = pickBestVoice(voices, effectiveDialect);

      // CRITICAL: If text is Arabic and the OS has ZERO Arabic voices installed, skip broken English fallback!
      if (hasArabic && !picked) {
        params.onEnd?.();
        return;
      }

      const chunks = chunkTextForSpeech(clean, 180);
      if (chunks.length === 0) {
        params.onEnd?.();
        return;
      }

      let started = false;
      const speakChunk = (idx: number) => {
        if (myGen !== activeSpeakGen) return;
        if (idx >= chunks.length) {
          params.onEnd?.();
          return;
        }
        const utter = new SpeechSynthesisUtterance(chunks[idx]!);
        if (picked) {
          utter.voice = picked;
          utter.lang = picked.lang;
        } else {
          utter.lang = effectiveDialect;
        }
        utter.rate = params.rate ?? (effectiveDialect.startsWith("ar") ? 1.02 : 1.0);
        utter.pitch = 1.0;
        utter.onstart = () => {
          if (myGen !== activeSpeakGen) return;
          if (!started) {
            started = true;
            params.onStart?.();
          }
        };
        utter.onend = () => {
          if (myGen !== activeSpeakGen) return;
          speakChunk(idx + 1);
        };
        utter.onerror = (ev) => {
          if (myGen !== activeSpeakGen) return;
          const code = (ev as { error?: string })?.error;
          if (code === "canceled" || code === "interrupted") return;
          params.onError?.();
        };
        if (synth.paused) synth.resume();
        synth.speak(utter);
      };

      // 60ms post-cancel defer avoids Chromium's `cancel()` + immediate `speak()` silent drop race
      activeSynthTimer = window.setTimeout(() => {
        activeSynthTimer = null;
        speakChunk(0);
      }, 60);
    };

    if (synth.getVoices().length === 0) {
      let fired = false;
      const runOnce = () => {
        if (fired || myGen !== activeSpeakGen) return;
        fired = true;
        startChunkedPlayback();
      };
      synth.onvoiceschanged = runOnce;
      window.setTimeout(runOnce, 240);
    } else {
      startChunkedPlayback();
    }
    return true;
  } catch {
    params.onError?.();
    return false;
  }
}

/**
 * Primary Neural Egyptian Arabic / Arabic / English TTS player:
 * Fetches natural `audio/wav` from `/api/ai/admin/tts` with AbortController barge-in support,
 * plays via `<audio>` (works identically across Windows/Mac/Android/iOS), and falls back seamlessly
 * to hardened Browser `speechSynthesis` if server TTS is unavailable.
 */
export async function speakTextWithNeuralTts(params: {
  text: string;
  dialect: AdminAiDialect;
  authToken?: string | null;
  endpoint?: string;
  signal?: AbortSignal;
  rate?: number;
  onStart?: () => void;
  onEnd?: () => void;
  onError?: () => void;
  fetchImpl?: typeof fetch;
}): Promise<"neural" | "browser" | "none"> {
  const clean = sanitizeTextForSpeech(params.text);
  if (!clean) {
    params.onEnd?.();
    return "none";
  }

  const hasArabic = /[\u0600-\u06FF]/.test(clean);
  const effectiveDialect: AdminAiDialect = hasArabic
    ? params.dialect === "en-US"
      ? detectDialectFromText(clean)
      : params.dialect
    : "en-US";

  stopSpeaking();
  const myGen = activeSpeakGen;

  if (params.signal?.aborted) return "none";

  const canTryNeural =
    Boolean(params.authToken) &&
    typeof window !== "undefined" &&
    typeof Audio !== "undefined";

  if (canTryNeural) {
    const controller = new AbortController();
    activeTtsAbort = controller;
    const onExternalAbort = () => controller.abort();
    params.signal?.addEventListener("abort", onExternalAbort, { once: true });
    const fetchFn = params.fetchImpl ?? fetch;

    try {
      const res = await fetchFn(params.endpoint || "/api/ai/admin/tts", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${params.authToken}`,
        },
        body: JSON.stringify({ text: clean, dialect: effectiveDialect }),
        signal: controller.signal,
      });

      if (myGen !== activeSpeakGen || params.signal?.aborted) {
        params.signal?.removeEventListener("abort", onExternalAbort);
        return "none";
      }

      const ct = (res.headers.get("content-type") || "").toLowerCase();
      if (res.ok && ct.startsWith("audio/")) {
        const blob = await res.blob();
        if (myGen !== activeSpeakGen) return "none";

        if (blob.size > 44) {
          const objectUrl = URL.createObjectURL(blob);
          const audio = new Audio(objectUrl);
          audio.preload = "auto";
          activeAudioEl = audio;
          activeAudioUrl = objectUrl;

          let started = false;
          const markStarted = () => {
            if (!started && myGen === activeSpeakGen) {
              started = true;
              params.onStart?.();
            }
          };

          audio.onplay = markStarted;
          audio.onplaying = markStarted;
          audio.onended = () => {
            cleanupActiveAudioElement();
            if (myGen === activeSpeakGen) params.onEnd?.();
          };
          audio.onerror = () => {
            cleanupActiveAudioElement();
            if (myGen !== activeSpeakGen) return;
            const ok = speakTextWithBestVoice({
              text: clean,
              dialect: effectiveDialect,
              rate: params.rate,
              onStart: params.onStart,
              onEnd: params.onEnd,
              onError: params.onError,
            });
            if (!ok) params.onError?.();
          };

          try {
            await audio.play();
            markStarted();
            return "neural";
          } catch {
            cleanupActiveAudioElement();
            if (myGen !== activeSpeakGen) return "none";
            // Autoplay or audio decode failure -> fall through to browser fallback
          }
        }
      }
    } catch (err) {
      if (
        myGen !== activeSpeakGen ||
        (err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError"))
      ) {
        return "none";
      }
      // Network/503 failure -> fall through cleanly to hardened browser TTS
    } finally {
      params.signal?.removeEventListener("abort", onExternalAbort);
      if (activeTtsAbort === controller) {
        activeTtsAbort = null;
      }
    }
  }

  if (myGen !== activeSpeakGen || params.signal?.aborted) return "none";

  const ok = speakTextWithBestVoice({
    text: clean,
    dialect: effectiveDialect,
    rate: params.rate,
    onStart: params.onStart,
    onEnd: params.onEnd,
    onError: params.onError,
  });
  return ok ? "browser" : "none";
}

export function startBrowserSpeechRecognition(params: {
  dialect: AdminAiDialect;
  onInterim: (text: string) => void;
  onFinal: (text: string) => void;
  onError: (code: string) => void;
  onEnd: () => void;
}): BrowserSpeechRecognitionInstance | null {
  const Ctor = getSpeechRecognitionCtor();
  if (!Ctor) return null;

  const recognition = new Ctor();
  recognition.lang = params.dialect;
  recognition.continuous = false;
  recognition.interimResults = true;
  recognition.maxAlternatives = 1;

  let finalAccum = "";
  let lastInterim = "";
  let aborted = false;
  let emitted = false;

  recognition.onresult = (ev) => {
    let interim = "";
    let sawFinal = false;
    for (let i = ev.resultIndex; i < ev.results.length; i++) {
      const res = ev.results[i];
      const text = res?.[0]?.transcript ?? "";
      if (res?.isFinal) {
        finalAccum += `${text} `;
        sawFinal = true;
      } else {
        interim += text;
      }
    }
    if (interim.trim()) {
      lastInterim = interim.trim();
    } else if (sawFinal) {
      lastInterim = "";
    }
    const combined = `${finalAccum}${interim}`.trim();
    if (combined) params.onInterim(combined);
  };

  recognition.onerror = (ev) => {
    if (ev.error === "aborted") aborted = true;
    params.onError(ev.error || "speech_error");
  };

  recognition.onend = () => {
    if (!aborted && !emitted) {
      emitted = true;
      const merged = `${finalAccum}${lastInterim}`.trim();
      const cleanFinal = merged || (finalAccum || lastInterim).trim();
      if (cleanFinal) params.onFinal(cleanFinal);
    }
    params.onEnd();
  };

  try {
    recognition.start();
    return recognition;
  } catch {
    params.onError("start_failed");
    return null;
  }
}

export interface AudioRecordingResult {
  blob: Blob;
  mimeType: string;
  hadSpeech: boolean;
  peakRms: number;
  durationMs: number;
}

export type RecordedAudioPayload = AudioRecordingResult;

export interface StartAudioRecordingOptions {
  maxDurationMs?: number;
  /** Auto-stop after this many ms of post-speech silence (0 disables VAD auto-stop). Default 1800ms. */
  silenceAutoStopMs?: number;
  /** Alias for `silenceAutoStopMs`. */
  silenceTimeoutMs?: number;
  /** Whether silence VAD auto-stop is enabled (defaults to true). */
  enableVad?: boolean;
  /** Minimum RMS energy (0..1) treated as speech. Default 0.015. */
  speechThresholdRms?: number;
  /** Live normalized mic level (0..1) for waveform bars. */
  onVolumeLevel?: (level: number) => void;
  /** Invoked when VAD silence or maxDurationMs stops recording automatically so UI never freezes. */
  onAutoStop?: (audio: AudioRecordingResult | null) => void;
}

export interface ActiveAudioRecorder {
  stop: () => Promise<AudioRecordingResult | null>;
  cancel: () => void;
}

export async function startAudioRecording(
  optionsOrMaxDurationMs: number | StartAudioRecordingOptions = 45_000,
): Promise<ActiveAudioRecorder> {
  if (!isMediaRecorderSupported()) {
    throw new Error("Microphone recording is not supported in this browser.");
  }

  const opts: StartAudioRecordingOptions =
    typeof optionsOrMaxDurationMs === "number"
      ? { maxDurationMs: optionsOrMaxDurationMs }
      : optionsOrMaxDurationMs;

  const maxDurationMs = opts.maxDurationMs ?? 45_000;
  const rawSilenceMs = opts.silenceTimeoutMs ?? opts.silenceAutoStopMs ?? 1_800;
  const silenceAutoStopMs = opts.enableVad === false ? 0 : rawSilenceMs;
  const speechThresholdRms = opts.speechThresholdRms ?? 0.015;

  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
  } catch {
    // Graceful fallback if a browser rejects advanced constraints
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  }

  const preferredMimes = [
    "audio/webm;codecs=opus",
    "audio/webm",
    "audio/mp4",
    "audio/ogg;codecs=opus",
  ];
  const chosenMime =
    preferredMimes.find(
      (m) => typeof MediaRecorder.isTypeSupported === "function" && MediaRecorder.isTypeSupported(m),
    ) ?? "";

  const recorder = chosenMime
    ? new MediaRecorder(stream, { mimeType: chosenMime })
    : new MediaRecorder(stream);

  const chunks: BlobPart[] = [];
  const startedAtMs = Date.now();
  let cancelled = false;
  let stopped = false;
  let manualStop = false;
  let autoStopDelivered = false;

  // WebAudio AnalyserNode for live RMS volume bars + post-speech silence VAD
  let audioCtx: AudioContext | null = null;
  let vadInterval: number | null = null;
  let vadAvailable = false;
  let hadSpeech = false;
  let speechFrames = 0;
  let peakRms = 0;
  let lastSpeechMs = startedAtMs;

  recorder.ondataavailable = (ev) => {
    if (ev.data && ev.data.size > 0) chunks.push(ev.data);
  };

  const cleanupResources = () => {
    if (vadInterval !== null) {
      window.clearInterval(vadInterval);
      vadInterval = null;
    }
    if (audioCtx) {
      const ctxToClose = audioCtx;
      audioCtx = null;
      void ctxToClose.close().catch(() => {});
    }
    for (const track of stream.getTracks()) {
      try {
        track.stop();
      } catch {
        /* ignore */
      }
    }
    opts.onVolumeLevel?.(0);
  };

  const stopPromise = new Promise<AudioRecordingResult | null>((resolve) => {
    recorder.onstop = () => {
      cleanupResources();
      if (cancelled || chunks.length === 0) {
        resolve(null);
        return;
      }
      const finalMime = recorder.mimeType || chosenMime || "audio/webm";
      resolve({
        blob: new Blob(chunks, { type: finalMime }),
        mimeType: finalMime,
        hadSpeech: vadAvailable ? hadSpeech : true,
        peakRms,
        durationMs: Math.max(0, Date.now() - startedAtMs),
      });
    };
    recorder.onerror = () => {
      cleanupResources();
      resolve(null);
    };
  });

  let autoStopTimer = 0;
  const triggerAutoStop = () => {
    if (stopped || manualStop || cancelled) return;
    stopped = true;
    window.clearTimeout(autoStopTimer);
    if (vadInterval !== null) {
      window.clearInterval(vadInterval);
      vadInterval = null;
    }
    try {
      if (recorder.state !== "inactive") {
        recorder.stop();
      }
    } catch {
      cleanupResources();
    }
    void stopPromise.then((result) => {
      if (!manualStop && !cancelled && !autoStopDelivered) {
        autoStopDelivered = true;
        opts.onAutoStop?.(result);
      }
    });
  };

  try {
    const AudioCtx = getAudioContextCtor();
    if (AudioCtx) {
      audioCtx = new AudioCtx();
      const source = audioCtx.createMediaStreamSource(stream);
      const analyser = audioCtx.createAnalyser();
      analyser.fftSize = 1024;
      analyser.smoothingTimeConstant = 0.5;
      source.connect(analyser);
      const dataArray = new Uint8Array(analyser.fftSize);
      vadAvailable = true;

      vadInterval = window.setInterval(() => {
        if (stopped || cancelled) return;
        analyser.getByteTimeDomainData(dataArray);
        let sumSq = 0;
        for (let i = 0; i < dataArray.length; i++) {
          const centered = (dataArray[i]! - 128) / 128;
          sumSq += centered * centered;
        }
        const rms = Math.sqrt(sumSq / dataArray.length);
        if (rms > peakRms) peakRms = rms;
        const normalizedLevel = Math.min(1, Math.max(0, (rms - 0.005) * 7.5));
        opts.onVolumeLevel?.(normalizedLevel);

        const now = Date.now();
        if (rms >= speechThresholdRms) {
          speechFrames += 1;
          if (speechFrames >= 2 || rms >= speechThresholdRms * 1.5) {
            hadSpeech = true;
            lastSpeechMs = now;
          }
        } else {
          speechFrames = 0;
        }

        if (
          silenceAutoStopMs > 0 &&
          hadSpeech &&
          now - lastSpeechMs >= silenceAutoStopMs &&
          now - startedAtMs >= 900
        ) {
          triggerAutoStop();
        }
      }, 60);
    }
  } catch {
    vadAvailable = false;
  }

  autoStopTimer = window.setTimeout(() => {
    triggerAutoStop();
  }, maxDurationMs);

  recorder.start(250);

  return {
    stop: async () => {
      manualStop = true;
      window.clearTimeout(autoStopTimer);
      if (!stopped && recorder.state !== "inactive") {
        stopped = true;
        try {
          recorder.stop();
        } catch {
          cleanupResources();
          return null;
        }
      }
      return await stopPromise;
    },
    cancel: () => {
      window.clearTimeout(autoStopTimer);
      cancelled = true;
      stopped = true;
      try {
        if (recorder.state !== "inactive") recorder.stop();
      } catch {
        /* ignore */
      }
      cleanupResources();
    },
  };
}
