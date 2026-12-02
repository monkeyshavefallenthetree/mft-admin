/**
 * Server-side Audio Transcription Engine (Zero external npm dependencies; native fetch + FormData).
 *
 * Provider fallback chain:
 *   1. Groq Whisper (`GROQ_API_KEY`) — `whisper-large-v3` (backup `whisper-large-v3-turbo`)
 *      with `response_format="verbose_json"`, dynamic Egyptian/studio domain prompt hints,
 *      segment-level `no_speech_prob` / `avg_logprob` rejection, ghost-phrase stripping & 3-gram loop guard.
 *   2. Google Gemini Audio (`GEMINI_API_KEY`, BOTH `AIza...` and `AQ....` routed to
 *      `generativelanguage.googleapis.com/v1beta` with `x-goog-api-key`)
 *      — `gemini-3.5-transcribe` (fallback `gemini-3.1-flash-lite`) zero-hallucination multimodal STT.
 *
 * Security:
 * - Strict audio MIME whitelist (strips codec suffix like `;codecs=opus`).
 * - Hard 6 MB cap.
 * - Zero disk or Firestore persistence (purely in-memory transient buffer).
 */

import type { AdminAiDialect } from "@/lib/admin/adminAiTypes";

export const MAX_AUDIO_BYTES = 6 * 1024 * 1024; // 6 MB

export const EGYPTIAN_STUDIO_WHISPER_PROMPT =
  "محادثة بالمصري والإنجليزي لإدارة استوديو MFT: تاسك، مشروع، شريف، دعاء، جلوريا، شيفت، أوفرتايم، فولت، كانفا، درايف";

const MAX_WHISPER_PROMPT_CHARS = 220;

const ALLOWED_AUDIO_MIME_TO_EXT: Record<string, string> = {
  "audio/webm": "webm",
  "audio/mp4": "mp4",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/ogg": "ogg",
  "audio/wav": "wav",
  "audio/wave": "wav",
  "audio/x-wav": "wav",
  "audio/m4a": "m4a",
  "audio/x-m4a": "m4a",
  "audio/aac": "aac",
};

/** Known Arabic & English Whisper silence/subtitle hallucination ghost phrases. */
const WHISPER_GHOST_PATTERNS: RegExp[] = [
  /ترجم[ةه]\s+نانس[يى]\s+قنقر/gi,
  /نانس[يى]\s+قنقر/gi,
  /اشتركوا?\s+في\s+القنا[ةه]/gi,
  /لا\s+تنسوا?\s+الاشتراك/gi,
  /شكر[\u064B-\u065F]*[اأ]?[\u064B-\u065F]*\s+(?:لك[مو]?\s+)?(?:على\s+ال|لل|ال)?مشاهد[ةه]/gi,
  /تفعيل\s+زر\s+الجرس/gi,
  /^\s*(?:الترجم[ةه]|ترجم[ةه]|موسيق[ىي]|تصفيق|صمت)\s*[.،!؟]*\s*$/gi,
  /thank\s+you\s+(?:so\s+much\s+)?for\s+watching[.!]*/gi,
  /thanks\s+for\s+watching[.!]*/gi,
  /amara\.org/gi,
  /(?:subtitles?|transcribed)\s+by\s+(?:[^\n.!؟]|\.(?=[a-z]))+/gi,
  /please\s+subscribe\s+to\s+(?:my|our|the)\s+channel[.!]*/gi,
];

export type AudioValidationResult =
  | { ok: true; cleanMime: string; extension: string }
  | { ok: false; status: 400 | 413; error: string };

export function validateAudioUpload(params: {
  mimeType: string;
  sizeBytes: number;
}): AudioValidationResult {
  if (!Number.isFinite(params.sizeBytes) || params.sizeBytes <= 0) {
    return { ok: false, status: 400, error: "Audio file is empty." };
  }
  if (params.sizeBytes > MAX_AUDIO_BYTES) {
    return { ok: false, status: 413, error: "Audio file exceeds the 6 MB maximum size limit." };
  }
  const baseMime = (params.mimeType || "").split(";")[0].trim().toLowerCase();
  const ext = ALLOWED_AUDIO_MIME_TO_EXT[baseMime];
  if (!ext) {
    return {
      ok: false,
      status: 400,
      error: `Unsupported audio format "${baseMime || "unknown"}". Allowed: webm, mp4, mpeg, ogg, wav, m4a.`,
    };
  }
  return { ok: true, cleanMime: baseMime, extension: ext };
}

export interface AudioTranscribeResult {
  ok: boolean;
  text: string;
  /** True when audio reached a live provider cleanly but contained no intelligible speech (silence / rejected ghost). */
  emptySpeech?: boolean;
  provider?: "groq" | "gemini";
  model?: string;
  dialect: AdminAiDialect;
  status?: number;
  error?: string;
}

export interface AudioTranscribeDeps {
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

function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}

function normalizeDialect(raw?: string | null): AdminAiDialect {
  if (raw === "ar-SA" || raw === "en-US" || raw === "ar-EG") return raw;
  return "ar-EG";
}

export function buildWhisperDomainPrompt(promptHint?: string | null): string {
  const cleanHint = (promptHint ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[<>`{}[\]]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleanHint) return EGYPTIAN_STUDIO_WHISPER_PROMPT.slice(0, MAX_WHISPER_PROMPT_CHARS);
  const combined = `${EGYPTIAN_STUDIO_WHISPER_PROMPT}، ${cleanHint}`;
  return combined.slice(0, MAX_WHISPER_PROMPT_CHARS);
}

/**
 * Strips known Whisper silence hallucinations (e.g. "ترجمة نانسي قنقر", "Thank you for watching")
 * and detects/strips degenerate repetitive n-gram loops.
 */
export function stripWhisperHallucinations(rawText: string): string {
  if (!rawText) return "";
  let s = rawText.replace(/\u200B/g, "").trim();
  if (!s) return "";

  for (const pat of WHISPER_GHOST_PATTERNS) {
    s = s.replace(pat, " ");
  }

  // Strip punctuation-only leftovers
  s = s.replace(/^[\s.,،!؟?;:\-–—"'"()]+|[\s.,،!؟?;:\-–—"'"()]+$/g, "").replace(/\s+/g, " ").trim();
  if (!s) return "";

  // Detect & reject degenerate 1-to-3 word repetitive loops (e.g. "شكرا شكرا شكرا شكرا" or "لا لا لا لا")
  const tokens = s.split(/\s+/);
  if (tokens.length >= 6) {
    for (const n of [1, 2, 3]) {
      const counts = new Map<string, number>();
      let maxCount = 0;
      for (let i = 0; i <= tokens.length - n; i += n) {
        const gram = tokens.slice(i, i + n).join(" ").toLowerCase();
        const next = (counts.get(gram) ?? 0) + 1;
        counts.set(gram, next);
        if (next > maxCount) maxCount = next;
      }
      const totalChunks = Math.floor(tokens.length / n);
      if (totalChunks >= 3 && maxCount >= 3 && maxCount / totalChunks >= 0.75) {
        return "";
      }
    }
  }

  // Collapse inline consecutive 1-to-3 word repeats (works for BOTH Arabic and English; `\b` is ASCII-only!)
  s = s.replace(/(^|\s)(\S+(?:\s+\S+){0,2})(?:\s+\2){2,}(?=\s|$)/gi, "$1$2").trim();

  // Require at least 2 real letters/digits (ignore pure punctuation / single stray char)
  const alnumCount = (s.match(/[a-zA-Z0-9\u0600-\u06FF]/g) ?? []).length;
  return alnumCount >= 2 ? s : "";
}

interface WhisperVerboseSegment {
  text?: unknown;
  no_speech_prob?: unknown;
  avg_logprob?: unknown;
}

/**
 * Extracts clean speech from Groq Whisper `verbose_json` (or plain `json`) response,
 * rejecting silence/low-confidence hallucinated segments.
 */
export function filterWhisperVerboseTranscript(json: unknown): string {
  if (!json || typeof json !== "object") return "";
  const rec = json as { text?: unknown; segments?: unknown };

  if (Array.isArray(rec.segments) && rec.segments.length > 0) {
    const acceptedTexts: string[] = [];
    for (const rawSeg of rec.segments) {
      if (!rawSeg || typeof rawSeg !== "object") continue;
      const seg = rawSeg as WhisperVerboseSegment;
      const noSpeech = typeof seg.no_speech_prob === "number" ? seg.no_speech_prob : 0;
      const avgLogprob = typeof seg.avg_logprob === "number" ? seg.avg_logprob : 0;

      // Reject segments likely to be silence / background hum hallucinations
      if (noSpeech > 0.65) continue;
      if (noSpeech > 0.45 && avgLogprob < -0.95) continue;

      const txt = typeof seg.text === "string" ? seg.text.trim() : "";
      if (txt) acceptedTexts.push(txt);
    }
    return stripWhisperHallucinations(acceptedTexts.join(" "));
  }

  const rawText = typeof rec.text === "string" ? rec.text : "";
  return stripWhisperHallucinations(rawText);
}

function extractGeminiTranscript(json: unknown): string {
  if (!json || typeof json !== "object") return "";
  const candidates = (json as { candidates?: unknown }).candidates;
  if (!Array.isArray(candidates) || candidates.length === 0) return "";
  const parts = (candidates[0] as { content?: { parts?: unknown } })?.content?.parts;
  if (!Array.isArray(parts)) return "";
  const raw = parts
    .map((p) => {
      if (!p || typeof p !== "object") return "";
      const partObj = p as { text?: unknown; thought?: unknown };
      if (partObj.thought === true) return "";
      return typeof partObj.text === "string" ? partObj.text : "";
    })
    .join("")
    .trim();
  // Strip wrapping quotes/brackets if model emits `[silence]` or `""`
  if (/^\[?(?:silence|no speech|empty|صمت|لا يوجد كلام)\]?$/i.test(raw)) return "";
  return stripWhisperHallucinations(raw);
}

function buildGeminiSttUrl(model: string, useVertex: boolean): string {
  const encoded = encodeURIComponent(model);
  return useVertex
    ? `https://aiplatform.googleapis.com/v1/publishers/google/models/${encoded}:generateContent`
    : `https://generativelanguage.googleapis.com/v1beta/models/${encoded}:generateContent`;
}

export async function transcribeAudioBuffer(
  params: {
    buffer: ArrayBuffer | Uint8Array;
    mimeType: string;
    dialect?: AdminAiDialect | string | null;
    filename?: string;
    promptHint?: string | null;
  },
  deps: AudioTranscribeDeps = {},
): Promise<AudioTranscribeResult> {
  const dialect = normalizeDialect(params.dialect);
  const bytes =
    params.buffer instanceof Uint8Array ? params.buffer : new Uint8Array(params.buffer);

  const check = validateAudioUpload({
    mimeType: params.mimeType,
    sizeBytes: bytes.byteLength,
  });
  if (!check.ok) {
    return {
      ok: false,
      text: "",
      dialect,
      status: check.status,
      error: check.error,
    };
  }

  const env = deps.env ?? process.env;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const timeoutMs = deps.timeoutMs ?? 20_000;

  const groqKey = (env.GROQ_API_KEY ?? "").trim();
  const geminiKey = (env.GEMINI_API_KEY ?? "").trim();
  const whisperPrompt = buildWhisperDomainPrompt(params.promptHint);

  let lastOkProvider: "groq" | "gemini" | undefined;
  let lastOkModel: string | undefined;

  // 1. Primary STT: Groq Whisper Large v3 (backup whisper-large-v3-turbo) with verbose_json anti-hallucination
  if (groqKey) {
    const groqModels = ["whisper-large-v3", "whisper-large-v3-turbo"] as const;
    for (const model of groqModels) {
      try {
        const form = new FormData();
        const copy = new Uint8Array(bytes.byteLength);
        copy.set(bytes);
        const blob = new Blob([copy], { type: check.cleanMime });
        const fileName = params.filename?.trim() || `voice.${check.extension}`;
        form.append("file", blob, fileName);
        form.append("model", model);
        form.append("language", dialect.startsWith("en") ? "en" : "ar");
        form.append("prompt", whisperPrompt);
        form.append("response_format", "verbose_json");
        form.append("temperature", "0");

        const res = await fetchImpl("https://api.groq.com/openai/v1/audio/transcriptions", {
          method: "POST",
          headers: {
            Authorization: `Bearer ${groqKey}`,
          },
          body: form,
          signal: buildTimeoutSignal(timeoutMs),
        });

        if (res.ok) {
          lastOkProvider = "groq";
          lastOkModel = model;
          const json = (await res.json()) as unknown;
          const cleaned = filterWhisperVerboseTranscript(json);
          if (cleaned) {
            return {
              ok: true,
              text: cleaned,
              provider: "groq",
              model,
              dialect,
            };
          }
          // Whisper responded 200 OK but text was empty/rejected silence ghost -> fall through to Gemini STT!
          break;
        }
        if (res.status === 401 || res.status === 403) break;
      } catch {
        /* try backup whisper model or fall through to Gemini */
      }
    }
  }

  // 2. Fallback / Anti-Hallucination STT: Google Gemini (`gemini-3.5-transcribe` -> `gemini-3.1-flash-lite`)
  // Default ALL keys (AIza... and AQ....) to generativelanguage.googleapis.com/v1beta with x-goog-api-key.
  if (geminiKey) {
    const preferVertex = (env.GEMINI_USE_VERTEX ?? "").trim() === "1";
    const isAqKey = geminiKey.startsWith("AQ.");
    const endpointPlan: boolean[] = preferVertex ? [true] : isAqKey ? [false, true] : [false];
    const models = ["gemini-3.5-transcribe", "gemini-3.1-flash-lite"] as const;
    const base64Audio = toBase64(bytes);
    const hintSuffix = params.promptHint?.trim()
      ? ` Known studio names: ${params.promptHint.trim().slice(0, 140)}.`
      : "";
    const instruction =
      dialect === "ar-EG"
        ? `Transcribe this audio verbatim. Keep Egyptian Arabic (مصري) phrasing and any English studio terms exactly as spoken.${hintSuffix} If the audio is silent or contains no human speech, return an empty string. Return ONLY the plain transcript text with zero commentary.`
        : dialect === "ar-SA"
          ? `Transcribe this audio verbatim in Arabic (preserving any English terms spoken).${hintSuffix} If the audio is silent or contains no human speech, return an empty string. Return ONLY the plain transcript text with zero commentary.`
          : `Transcribe this audio verbatim in English (preserving any Arabic words if spoken).${hintSuffix} If the audio is silent or contains no human speech, return an empty string. Return ONLY the plain transcript text with zero commentary.`;

    for (const useVertex of endpointPlan) {
      let authFailed = false;
      for (const model of models) {
        const url = buildGeminiSttUrl(model, useVertex);
        try {
          const res = await fetchImpl(url, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-goog-api-key": geminiKey,
            },
            body: JSON.stringify({
              contents: [
                {
                  role: "user",
                  parts: [
                    { text: instruction },
                    {
                      inlineData: {
                        mimeType: check.cleanMime,
                        data: base64Audio,
                      },
                    },
                  ],
                },
              ],
              generationConfig: {
                temperature: 0.1,
                maxOutputTokens: 512,
              },
            }),
            signal: buildTimeoutSignal(timeoutMs),
          });

          if (res.ok) {
            lastOkProvider = "gemini";
            lastOkModel = model;
            const json = (await res.json()) as unknown;
            const text = extractGeminiTranscript(json);
            if (text) {
              return {
                ok: true,
                text,
                provider: "gemini",
                model,
                dialect,
              };
            }
            // Dedicated gemini-3.5-transcribe confirmed silence -> no need to waste another model call
            return {
              ok: true,
              text: "",
              emptySpeech: true,
              provider: "gemini",
              model,
              dialect,
            };
          }
          if (res.status === 401 || res.status === 403) {
            authFailed = true;
            break;
          }
        } catch {
          /* try next model */
        }
      }
      if (!authFailed) break;
    }
  }

  // If a provider succeeded with 200 OK but audio had no clear speech (filtered hallucination / silence)
  if (lastOkProvider) {
    return {
      ok: true,
      text: "",
      emptySpeech: true,
      provider: lastOkProvider,
      model: lastOkModel,
      dialect,
    };
  }

  if (!groqKey && !geminiKey) {
    return {
      ok: false,
      text: "",
      dialect,
      status: 503,
      error:
        "Server voice transcription requires GROQ_API_KEY or GEMINI_API_KEY. Use Browser Live Mic or add a free Groq/Gemini key.",
    };
  }

  return {
    ok: false,
    text: "",
    dialect,
    status: 502,
    error: "Unable to transcribe audio right now. Please try speaking again or switch to Browser Live Mic.",
  };
}
