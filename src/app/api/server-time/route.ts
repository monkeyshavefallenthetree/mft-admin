import { NextResponse } from "next/server";
import { cairoYmd } from "@/lib/admin/cairoTime";

export const dynamic = "force-dynamic";

/**
 * Authoritative server clock endpoint so HR & Account Manager shift timers and
 * Cairo calendar-day keys remain accurate regardless of local device clock skew.
 */
export async function GET() {
  const nowMs = Date.now();
  return NextResponse.json(
    {
      nowMs,
      iso: new Date(nowMs).toISOString(),
      cairoYmd: cairoYmd(nowMs),
    },
    {
      headers: {
        "Cache-Control": "no-store, no-cache, must-revalidate, max-age=0",
        Pragma: "no-cache",
      },
    },
  );
}
