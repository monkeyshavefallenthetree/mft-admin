/**
 * Egyptian Arabic (مصري) + Standard Arabic + English Voice Engine for MFT Admin Super AI.
 * Zero external npm dependencies — pure testable helpers + native Web Speech API / MediaRecorder / speechSynthesis.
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

export function stopSpeaking(): void {
  if (!isSpeechSynthesisSupported()) return;
  try {
    window.speechSynthesis.cancel();
  } catch {
    /* ignore */
  }
}

export function speakTextWithBestVoice(params: {
  text: string;
  dialect: AdminAiDialect;
  rate?: number;
  onStart?: () => void;
  onEnd?: () => void;
  onError?: () => void;
}): boolean {
  if (!isSpeechSynthesisSupported()) return false;
  const clean = sanitizeTextForSpeech(params.text);
  if (!clean) return false;

  const effectiveDialect = /[\u0600-\u06FF]/.test(clean)
    ? params.dialect === "en-US"
      ? detectDialectFromText(clean)
      : params.dialect
    : "en-US";

  try {
    const synth = window.speechSynthesis;
    synth.cancel();

    const speakNow = () => {
      const utter = new SpeechSynthesisUtterance(clean);
      const voices = synth.getVoices();
      const picked = pickBestVoice(voices, effectiveDialect);
      if (picked) {
        utter.voice = picked;
        utter.lang = picked.lang;
      } else {
        utter.lang = effectiveDialect;
      }
      utter.rate = params.rate ?? (effectiveDialect.startsWith("ar") ? 1.02 : 1.0);
      utter.pitch = 1.0;
      utter.onstart = () => params.onStart?.();
      utter.onend = () => params.onEnd?.();
      utter.onerror = () => params.onError?.();
      synth.speak(utter);
    };

    if (synth.getVoices().length === 0) {
      let fired = false;
      const runOnce = () => {
        if (fired) return;
        fired = true;
        speakNow();
      };
      synth.onvoiceschanged = runOnce;
      window.setTimeout(runOnce, 180);
    } else {
      speakNow();
    }
    return true;
  } catch {
    params.onError?.();
    return false;
  }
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

  recognition.onresult = (ev) => {
    let interim = "";
    for (let i = ev.resultIndex; i < ev.results.length; i++) {
      const res = ev.results[i];
      const text = res?.[0]?.transcript ?? "";
      if (res?.isFinal) finalAccum += `${text} `;
      else interim += text;
    }
    const combined = `${finalAccum}${interim}`.trim();
    if (combined) params.onInterim(combined);
  };

  recognition.onerror = (ev) => {
    params.onError(ev.error || "speech_error");
  };

  recognition.onend = () => {
    const cleanFinal = finalAccum.trim();
    if (cleanFinal) params.onFinal(cleanFinal);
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

export interface ActiveAudioRecorder {
  stop: () => Promise<{ blob: Blob; mimeType: string } | null>;
  cancel: () => void;
}

export async function startAudioRecording(maxDurationMs = 45_000): Promise<ActiveAudioRecorder> {
  if (!isMediaRecorderSupported()) {
    throw new Error("Microphone recording is not supported in this browser.");
  }
  const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  const preferredMimes = [
    "audio/webm;codecs=opus",
    "audio/webm",
    "audio/mp4",
    "audio/ogg;codecs=opus",
  ];
  const chosenMime =
    preferredMimes.find((m) => typeof MediaRecorder.isTypeSupported === "function" && MediaRecorder.isTypeSupported(m)) ??
    "";

  const recorder = chosenMime
    ? new MediaRecorder(stream, { mimeType: chosenMime })
    : new MediaRecorder(stream);

  const chunks: BlobPart[] = [];
  let cancelled = false;
  let stopped = false;

  recorder.ondataavailable = (ev) => {
    if (ev.data && ev.data.size > 0) chunks.push(ev.data);
  };

  const cleanupTracks = () => {
    for (const track of stream.getTracks()) {
      try {
        track.stop();
      } catch {
        /* ignore */
      }
    }
  };

  const stopPromise = new Promise<{ blob: Blob; mimeType: string } | null>((resolve) => {
    recorder.onstop = () => {
      cleanupTracks();
      if (cancelled || chunks.length === 0) {
        resolve(null);
        return;
      }
      const finalMime = recorder.mimeType || chosenMime || "audio/webm";
      resolve({ blob: new Blob(chunks, { type: finalMime }), mimeType: finalMime });
    };
    recorder.onerror = () => {
      cleanupTracks();
      resolve(null);
    };
  });

  const autoStopTimer = window.setTimeout(() => {
    if (!stopped && recorder.state !== "inactive") {
      stopped = true;
      try {
        recorder.stop();
      } catch {
        cleanupTracks();
      }
    }
  }, maxDurationMs);

  recorder.start(250);

  return {
    stop: async () => {
      window.clearTimeout(autoStopTimer);
      if (!stopped && recorder.state !== "inactive") {
        stopped = true;
        try {
          recorder.stop();
        } catch {
          cleanupTracks();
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
      cleanupTracks();
    },
  };
}
