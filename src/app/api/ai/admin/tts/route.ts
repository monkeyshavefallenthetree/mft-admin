import { NextResponse } from "next/server";
import { verifyAdminAiRequest } from "@/lib/server/adminAiAuth";
import { defaultAdminAiRateLimiter } from "@/lib/server/adminAiHandler";
import { MAX_TTS_TEXT_CHARS, synthesizeSpeechBuffer } from "@/lib/server/audioTts";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: Request) {
  const authRes = await verifyAdminAiRequest(req.headers.get("authorization"));
  if (!authRes.ok) {
    return NextResponse.json({ ok: false, error: authRes.error }, { status: authRes.status });
  }

  const limitCheck = defaultAdminAiRateLimiter.check(authRes.uid);
  if (!limitCheck.allowed) {
    return NextResponse.json(
      { ok: false, error: "Rate limit exceeded. Please wait before requesting audio again." },
      {
        status: 429,
        headers: limitCheck.retryAfterSec
          ? { "Retry-After": String(limitCheck.retryAfterSec) }
          : undefined,
      },
    );
  }

  let body: Record<string, unknown>;
  try {
    const parsed = (await req.json()) as unknown;
    body = parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return NextResponse.json({ ok: false, error: "Invalid JSON body." }, { status: 400 });
  }

  const text = typeof body.text === "string" ? body.text.trim() : "";
  if (!text || text.length > MAX_TTS_TEXT_CHARS * 2) {
    return NextResponse.json(
      { ok: false, error: `Text must be between 1 and ${MAX_TTS_TEXT_CHARS * 2} characters.` },
      { status: 400 },
    );
  }

  const dialect = typeof body.dialect === "string" ? body.dialect : "ar-EG";
  const result = await synthesizeSpeechBuffer({ text, dialect });

  if (!result.ok || !result.audio) {
    return NextResponse.json(
      {
        ok: false,
        fallback: "browser",
        error: result.error || "Neural TTS unavailable.",
      },
      { status: 503 },
    );
  }

  return new Response(Buffer.from(result.audio), {
    status: 200,
    headers: {
      "Content-Type": result.mimeType || "audio/wav",
      "Cache-Control": "no-store",
      ...(result.provider ? { "X-TTS-Provider": result.provider } : {}),
      ...(result.model ? { "X-TTS-Model": result.model } : {}),
    },
  });
}
