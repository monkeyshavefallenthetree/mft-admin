/**
 * Server-side Audio Transcription Engine (Zero external npm dependencies; native fetch + FormData).
 *
 * Provider fallback chain:
 *   1. Groq Whisper (`GROQ_API_KEY`) — `whisper-large-v3-turbo` with Egyptian Arabic + MFT domain prompt.
 *   2. Google Gemini Audio (`GEMINI_API_KEY`, supports both AI Studio `AIza...` and Vertex Express `AQ....`)
 *      — `gemini-2.5-flash` (fallback `gemini-2.5-flash-lite`) multimodal `inlineData` verbatim transcription.
 *
 * Security:
 * - Strict audio MIME whitelist (strips codec suffix like `;codecs=opus`).
 * - Hard 6 MB cap.
 * - Zero disk or Firestore persistence (purely in-memory transient buffer).
 */

import type { AdminAiDialect } from "@/lib/admin/adminAiTypes";

export const MAX_AUDIO_BYTES = 6 * 1024 * 1024; // 6 MB

export const EGYPTIAN_STUDIO_WHISPER_PROMPT =
  "محادثة بالمصري والعربي والإنجليزي لإدارة استوديو MFT: تاسك، مشروع، شيفت، شيك إن، أوفرتايم، أكونت مانجر، تقرير، لائحة، حضور، مرتبات، دعاء، جلوريا، سيلك ميدو";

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

function extractGeminiTranscript(json: unknown): string {
  if (!json || typeof json !== "object") return "";
  const candidates = (json as { candidates?: unknown }).candidates;
  if (!Array.isArray(candidates) || candidates.length === 0) return "";
  const parts = (candidates[0] as { content?: { parts?: unknown } })?.content?.parts;
  if (!Array.isArray(parts)) return "";
  return parts
    .map((p) =>
      p && typeof p === "object" && typeof (p as { text?: unknown }).text === "string"
        ? (p as { text: string }).text
        : "",
    )
    .join("")
    .trim();
}

export async function transcribeAudioBuffer(
  params: {
    buffer: ArrayBuffer | Uint8Array;
    mimeType: string;
    dialect?: AdminAiDialect | string | null;
    filename?: string;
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

  // 1. Primary STT: Groq Whisper Large v3 Turbo (excellent Egyptian Arabic + mixed English!)
  if (groqKey) {
    try {
      const form = new FormData();
      const copy = new Uint8Array(bytes.byteLength);
      copy.set(bytes);
      const blob = new Blob([copy], { type: check.cleanMime });
      const fileName = params.filename?.trim() || `voice.${check.extension}`;
      form.append("file", blob, fileName);
      form.append("model", "whisper-large-v3-turbo");
      form.append("language", dialect.startsWith("en") ? "en" : "ar");
      form.append("prompt", EGYPTIAN_STUDIO_WHISPER_PROMPT);
      form.append("response_format", "json");

      const res = await fetchImpl("https://api.groq.com/openai/v1/audio/transcriptions", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${groqKey}`,
        },
        body: form,
        signal: buildTimeoutSignal(timeoutMs),
      });

      if (res.ok) {
        const json = (await res.json()) as { text?: unknown };
        const text = typeof json?.text === "string" ? json.text.trim() : "";
        if (text) {
          return {
            ok: true,
            text,
            provider: "groq",
            model: "whisper-large-v3-turbo",
            dialect,
          };
        }
      }
    } catch {
      /* fall through to Gemini */
    }
  }

  // 2. Fallback STT: Google Gemini Audio (supports AI Studio AIza... and Vertex Express AQ....)
  if (geminiKey) {
    const isVertexExpress = geminiKey.startsWith("AQ.");
    const models = ["gemini-2.5-flash", "gemini-2.5-flash-lite"];
    const base64Audio = toBase64(bytes);
    const instruction =
      dialect === "ar-EG"
        ? "Transcribe this audio verbatim. Keep Egyptian Arabic (مصري) phrasing and any English studio terms exactly as spoken. Return ONLY the plain transcript text with zero commentary."
        : dialect === "ar-SA"
          ? "Transcribe this audio verbatim in Arabic (preserving any English terms spoken). Return ONLY the plain transcript text with zero commentary."
          : "Transcribe this audio verbatim in English (preserving any Arabic words if spoken). Return ONLY the plain transcript text with zero commentary.";

    for (const model of models) {
      const url = isVertexExpress
        ? `https://aiplatform.googleapis.com/v1/publishers/google/models/${encodeURIComponent(
            model,
          )}:generateContent`
        : `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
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
        }
        if (res.status === 401 || res.status === 403) break;
      } catch {
        /* try next model */
      }
    }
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
