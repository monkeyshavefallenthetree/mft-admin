/**
 * Server-side Neural Egyptian Arabic / Arabic / English Text-to-Speech (Zero external npm dependencies).
 *
 * Provider chain (uses existing free GEMINI_API_KEY on `generativelanguage.googleapis.com/v1beta`):
 *   1. `gemini-3.8-flash-lite-tts` — returns ready-to-play `audio/wav` directly (or wraps L16 PCM)
 *   2. `gemini-3.1-flash-tts-preview` — returns `audio/l16; rate=24000; channels=1`, wrapped via `pcm16ToWavBuffer`
 *   3. Optional Groq `canopylabs/orpheus-arabic-saudi` / `orpheus-v1-english` ONLY if `GROQ_ORPHEUS_TTS_ENABLED=1`
 *
 * Works identically on Windows Chrome, Edge, Firefox, Mac, Android, and iOS Safari with zero OS voice dependencies!
 */

import type { AdminAiDialect } from "@/lib/admin/adminAiTypes";

export const MAX_TTS_TEXT_CHARS = 950;
export const MAX_TTS_CACHE_ENTRIES = 24;

export const GEMINI_TTS_MODELS = [
  "gemini-3.8-flash-tts",
  "gemini-2.5-flash-preview-tts",
  "gemini-3.8-flash-lite-tts",
  "gemini-3.1-flash-tts-preview",
] as const;

interface CachedTtsEntry {
  audio: Uint8Array;
  mimeType: string;
  provider: "gemini" | "groq";
  model: string;
}

const ttsMemoryCache = new Map<string, CachedTtsEntry>();

export function clearAudioTtsCache(): void {
  ttsMemoryCache.clear();
}

function storeTtsCache(key: string, entry: CachedTtsEntry): void {
  if (ttsMemoryCache.has(key)) {
    ttsMemoryCache.delete(key);
  } else if (ttsMemoryCache.size >= MAX_TTS_CACHE_ENTRIES) {
    const oldestKey = ttsMemoryCache.keys().next().value;
    if (oldestKey !== undefined) {
      ttsMemoryCache.delete(oldestKey);
    }
  }
  ttsMemoryCache.set(key, {
    ...entry,
    audio: new Uint8Array(entry.audio),
  });
}

export interface AudioTtsResult {
  ok: boolean;
  audio?: Uint8Array;
  mimeType?: string;
  provider?: "gemini" | "groq";
  model?: string;
  status?: number;
  error?: string;
}

export interface AudioTtsDeps {
  fetchImpl?: typeof fetch;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
}

function buildTimeoutSignal(timeoutMs: number): AbortSignal | undefined {
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    return AbortSignal.timeout(timeoutMs);
  }
  return undefined;
}

function normalizeDialect(raw?: string | null): AdminAiDialect {
  if (raw === "ar-SA" || raw === "en-US" || raw === "ar-EG") return raw;
  return "ar-EG";
}

function sanitizeTtsInput(raw: string): string {
  return raw
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/\[(?:id|workerId|in_my_workspace|studio)[^\]]*\]/gi, " ")
    .replace(/\[([^\]]+)\]\((?:https?:\/\/|\/)[^)]+\)/g, "$1")
    .replace(/https?:\/\/\S+/g, " ")
    .replace(/[`*_~>|#]+/g, " ")
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_TTS_TEXT_CHARS);
}

/**
 * Wraps raw signed 16-bit little-endian PCM bytes (`audio/l16`) into a standard 44-byte RIFF/WAVE container.
 */
export function pcm16ToWavBuffer(
  pcmBytes: Uint8Array,
  sampleRate = 24_000,
  channels = 1,
): Uint8Array {
  const safeRate = Number.isFinite(sampleRate) && sampleRate >= 8_000 ? Math.round(sampleRate) : 24_000;
  const safeChannels = Number.isFinite(channels) && channels >= 1 && channels <= 2 ? Math.round(channels) : 1;
  const bitsPerSample = 16;
  const blockAlign = (safeChannels * bitsPerSample) / 8;
  const byteRate = safeRate * blockAlign;
  const dataSize = pcmBytes.byteLength;

  const out = new Uint8Array(44 + dataSize);
  const view = new DataView(out.buffer);

  // "RIFF"
  out[0] = 0x52;
  out[1] = 0x49;
  out[2] = 0x46;
  out[3] = 0x46;
  view.setUint32(4, 36 + dataSize, true);
  // "WAVE"
  out[8] = 0x57;
  out[9] = 0x41;
  out[10] = 0x56;
  out[11] = 0x45;
  // "fmt "
  out[12] = 0x66;
  out[13] = 0x6d;
  out[14] = 0x74;
  out[15] = 0x20;
  view.setUint32(16, 16, true); // PCM subchunk1 size
  view.setUint16(20, 1, true); // AudioFormat = 1 (PCM)
  view.setUint16(22, safeChannels, true);
  view.setUint32(24, safeRate, true);
  view.setUint32(28, byteRate, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bitsPerSample, true);
  // "data"
  out[36] = 0x64;
  out[37] = 0x61;
  out[38] = 0x74;
  out[39] = 0x61;
  view.setUint32(40, dataSize, true);

  out.set(pcmBytes, 44);
  return out;
}

function isRiffWav(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x41 &&
    bytes[10] === 0x56 &&
    bytes[11] === 0x45
  );
}

function parsePcmParams(mimeType: string): { sampleRate: number; channels: number } {
  const rateMatch = mimeType.match(/rate\s*=\s*(\d+)/i);
  const chanMatch = mimeType.match(/channels?\s*=\s*(\d+)/i);
  return {
    sampleRate: rateMatch ? Number(rateMatch[1]) : 24_000,
    channels: chanMatch ? Number(chanMatch[1]) : 1,
  };
}

function extractGeminiAudioPart(json: unknown): { bytes: Uint8Array; mimeType: string } | null {
  if (!json || typeof json !== "object") return null;
  const candidates = (json as { candidates?: unknown }).candidates;
  if (!Array.isArray(candidates) || candidates.length === 0) return null;
  const parts = (candidates[0] as { content?: { parts?: unknown } })?.content?.parts;
  if (!Array.isArray(parts)) return null;

  for (const part of parts) {
    if (!part || typeof part !== "object") continue;
    const inline = (part as { inlineData?: { mimeType?: unknown; data?: unknown } }).inlineData;
    if (inline && typeof inline.data === "string" && inline.data.length > 16) {
      const mime = typeof inline.mimeType === "string" ? inline.mimeType : "audio/l16; rate=24000; channels=1";
      const buf = Buffer.from(inline.data, "base64");
      const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
      if (bytes.byteLength > 0) {
        return { bytes, mimeType: mime };
      }
    }
  }
  return null;
}

function buildTtsPrompt(text: string, dialect: AdminAiDialect): string {
  const hasArabic = /[\u0600-\u06FF]/.test(text);
  if (dialect === "ar-EG" || (hasArabic && dialect !== "ar-SA")) {
    return `Read aloud naturally, warmly, and clearly in Egyptian Arabic (مصري), pronouncing English studio terms cleanly:\n\n${text}`;
  }
  if (dialect === "ar-SA" || hasArabic) {
    return `Read aloud clearly and professionally in Modern Standard Arabic:\n\n${text}`;
  }
  return `Read aloud clearly and naturally in professional English:\n\n${text}`;
}

export async function synthesizeSpeechBuffer(
  params: {
    text: string;
    dialect?: AdminAiDialect | string | null;
    fetchImpl?: typeof fetch;
    env?: Record<string, string | undefined>;
    timeoutMs?: number;
  },
  deps: AudioTtsDeps = {},
): Promise<AudioTtsResult> {
  const dialect = normalizeDialect(params.dialect);
  const cleanText = sanitizeTtsInput(params.text || "");
  if (!cleanText) {
    return {
      ok: false,
      status: 400,
      error: "No speakable text provided.",
    };
  }

  const cacheKey = `${dialect}:${cleanText}`;
  const cached = ttsMemoryCache.get(cacheKey);
  if (cached) {
    return {
      ok: true,
      audio: new Uint8Array(cached.audio),
      mimeType: cached.mimeType,
      provider: cached.provider,
      model: cached.model,
    };
  }

  const env = deps.env ?? params.env ?? process.env;
  const fetchImpl = deps.fetchImpl ?? params.fetchImpl ?? fetch;
  const timeoutMs = deps.timeoutMs ?? params.timeoutMs ?? 20_000;
  const geminiKey = (env.GEMINI_API_KEY ?? "").trim();
  const groqKey = (env.GROQ_API_KEY ?? "").trim();
  const groqOrpheusEnabled = (env.GROQ_ORPHEUS_TTS_ENABLED ?? "").trim() === "1";

  // 1. Primary Neural TTS: Gemini (`gemini-3.8-flash-lite-tts` -> `gemini-3.1-flash-tts-preview`)
  if (geminiKey) {
    const promptText = buildTtsPrompt(cleanText, dialect);
    const voiceName = (env.GEMINI_TTS_VOICE ?? "").trim() || "Kore";

    for (const model of GEMINI_TTS_MODELS) {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
        model,
      )}:generateContent`;
      try {
        const res = await fetchImpl(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-goog-api-key": geminiKey,
          },
          body: JSON.stringify({
            contents: [{ role: "user", parts: [{ text: promptText }] }],
            generationConfig: {
              responseModalities: ["AUDIO"],
              speechConfig: {
                voiceConfig: {
                  prebuiltVoiceConfig: { voiceName },
                },
              },
            },
          }),
          signal: buildTimeoutSignal(timeoutMs),
        });

        if (res.ok) {
          const json = (await res.json()) as unknown;
          const extracted = extractGeminiAudioPart(json);
          if (extracted) {
            const lowerMime = extracted.mimeType.toLowerCase();
            let finalAudio: Uint8Array;
            let finalMime: string;
            if (isRiffWav(extracted.bytes) || lowerMime.includes("audio/wav") || lowerMime.includes("audio/x-wav")) {
              finalAudio = extracted.bytes;
              finalMime = "audio/wav";
            } else if (lowerMime.includes("audio/l16") || lowerMime.includes("audio/pcm")) {
              const { sampleRate, channels } = parsePcmParams(extracted.mimeType);
              finalAudio = pcm16ToWavBuffer(extracted.bytes, sampleRate, channels);
              finalMime = "audio/wav";
            } else {
              finalAudio = extracted.bytes;
              finalMime = extracted.mimeType.split(";")[0].trim() || "audio/wav";
            }
            if (finalAudio.byteLength > 44) {
              storeTtsCache(cacheKey, {
                audio: finalAudio,
                mimeType: finalMime,
                provider: "gemini",
                model,
              });
            }
            return {
              ok: true,
              audio: finalAudio,
              mimeType: finalMime,
              provider: "gemini",
              model,
            };
          }
        }
        if (res.status === 401 || res.status === 403) break;
      } catch {
        /* try next TTS model */
      }
    }
  }

  // 2. Optional Groq Orpheus TTS fallback (ONLY when org explicitly enables GROQ_ORPHEUS_TTS_ENABLED=1)
  if (groqOrpheusEnabled && groqKey) {
    const isArabic = /[\u0600-\u06FF]/.test(cleanText) || dialect.startsWith("ar");
    const model = isArabic ? "canopylabs/orpheus-arabic-saudi" : "canopylabs/orpheus-v1-english";
    const voice = isArabic ? "fahad" : "autumn";
    try {
      const res = await fetchImpl("https://api.groq.com/openai/v1/audio/speech", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${groqKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model,
          voice,
          input: cleanText,
          response_format: "wav",
        }),
        signal: buildTimeoutSignal(timeoutMs),
      });
      if (res.ok) {
        const arr = new Uint8Array(await res.arrayBuffer());
        if (arr.byteLength > 44) {
          storeTtsCache(cacheKey, {
            audio: arr,
            mimeType: "audio/wav",
            provider: "groq",
            model,
          });
          return {
            ok: true,
            audio: arr,
            mimeType: "audio/wav",
            provider: "groq",
            model,
          };
        }
      }
    } catch {
      /* fall through to 503 browser fallback */
    }
  }

  return {
    ok: false,
    status: 503,
    error: "Neural TTS is currently unavailable; use browser speech synthesis fallback.",
  };
}
