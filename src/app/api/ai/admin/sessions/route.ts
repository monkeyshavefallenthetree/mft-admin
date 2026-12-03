import { NextRequest, NextResponse } from "next/server";
import {
  handleAdminAiSessionsDelete,
  handleAdminAiSessionsGet,
  handleAdminAiSessionsPost,
} from "@/lib/server/adminAiSessionsHandler";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  const res = await handleAdminAiSessionsGet({
    authHeader: req.headers.get("authorization"),
    searchParams: req.nextUrl.searchParams,
  });
  return NextResponse.json(res.body, { status: res.status });
}

export async function POST(req: NextRequest) {
  let body: unknown = null;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }
  const res = await handleAdminAiSessionsPost({
    authHeader: req.headers.get("authorization"),
    body,
  });
  return NextResponse.json(res.body, { status: res.status });
}

export async function DELETE(req: NextRequest) {
  const res = await handleAdminAiSessionsDelete({
    authHeader: req.headers.get("authorization"),
    searchParams: req.nextUrl.searchParams,
  });
  return NextResponse.json(res.body, { status: res.status });
}
