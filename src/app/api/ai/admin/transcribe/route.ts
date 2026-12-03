import { NextResponse } from "next/server";
import { verifyAdminAiRequest } from "@/lib/server/adminAiAuth";
import { defaultAdminAiRateLimiter } from "@/lib/server/adminAiHandler";
import { transcribeAudioBuffer, validateAudioUpload } from "@/lib/server/audioTranscribe";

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
      { ok: false, error: "Rate limit exceeded. Please wait before transcribing again." },
      {
        status: 429,
        headers: limitCheck.retryAfterSec
          ? { "Retry-After": String(limitCheck.retryAfterSec) }
          : undefined,
      },
    );
  }

  let formData: FormData;
  try {
    formData = await req.formData();
  } catch {
    return NextResponse.json(
      { ok: false, error: "Expected multipart/form-data containing an audio file." },
      { status: 400 },
    );
  }

  const audioField = formData.get("audio");
  if (!audioField || typeof audioField === "string" || typeof audioField.arrayBuffer !== "function") {
    return NextResponse.json(
      { ok: false, error: "Missing required audio file field." },
      { status: 400 },
    );
  }

  const dialectRaw = formData.get("dialect");
  const dialect = typeof dialectRaw === "string" ? dialectRaw : "ar-EG";
  const hintsRaw = formData.get("hints");
  const promptHint = typeof hintsRaw === "string" ? hintsRaw.slice(0, 1_500) : undefined;
  const fileName = "name" in audioField && typeof audioField.name === "string" ? audioField.name : undefined;
  const rawMimeType = audioField.type || "audio/webm";

  const preCheck = validateAudioUpload({
    mimeType: rawMimeType,
    sizeBytes: audioField.size,
  });
  if (!preCheck.ok) {
    return NextResponse.json(
      { ok: false, error: preCheck.error },
      { status: preCheck.status },
    );
  }

  const buffer = await audioField.arrayBuffer();
  const result = await transcribeAudioBuffer({
    buffer,
    mimeType: rawMimeType,
    dialect,
    filename: fileName,
    promptHint,
  });

  if (!result.ok) {
    return NextResponse.json(
      { ok: false, error: result.error || "Transcription failed." },
      { status: result.status ?? 502 },
    );
  }

  return NextResponse.json({
    ok: true,
    text: result.text,
    emptySpeech: Boolean(result.emptySpeech),
    provider: result.provider,
    model: result.model,
    dialect: result.dialect,
  });
}
