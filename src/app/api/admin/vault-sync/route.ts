import { NextRequest, NextResponse } from "next/server";
import {
  handleAdminVaultSyncDelete,
  handleAdminVaultSyncPost,
} from "@/lib/server/adminVaultSyncHandler";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  let body: unknown = null;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }
  const res = await handleAdminVaultSyncPost({
    authHeader: req.headers.get("authorization"),
    body,
  });
  return NextResponse.json(res.body, { status: res.status });
}

export async function DELETE(req: NextRequest) {
  let body: unknown = null;
  try {
    const raw = await req.text();
    if (raw.trim()) {
      body = JSON.parse(raw);
    }
  } catch {
    return NextResponse.json({ error: "Invalid JSON body." }, { status: 400 });
  }
  const res = await handleAdminVaultSyncDelete({
    authHeader: req.headers.get("authorization"),
    searchParams: req.nextUrl.searchParams,
    body,
  });
  return NextResponse.json(res.body, { status: res.status });
}
