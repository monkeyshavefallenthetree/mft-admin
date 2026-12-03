/**
 * Server HTTP handlers for `/api/ai/admin/sessions` (Supabase Postgres offload).
 *
 * Security & RBAC invariants:
 * - Authenticates strictly via Firebase ID token (`verifyAdminAiRequest`).
 * - `super_admin` may pass `allTeam=1` for audit/debug review across admin & worker chats.
 * - `ops_admin` and `hr_admin` strictly see/write/delete ONLY their own `app = 'admin'` sessions (`403` on cross-owner overwrite/delete).
 * - Gracefully returns `{ configured: false, source: "fallback" }` when Supabase isn't configured.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import {
  extractChatSessionMemory,
  sanitizeChatSessionMemory,
} from "@/lib/admin/aiChatMemory";
import type { SavedAiChatMessage, SavedAiChatSession } from "@/lib/admin/aiChatStorage";
import { verifyAdminAiRequest, type AdminAiAuthDeps } from "@/lib/server/adminAiAuth";
import {
  buildBilingualSearchText,
  getSupabaseServerClient,
  sanitizeIlikeQuery,
} from "@/lib/server/supabaseServer";

export interface AdminAiSessionsDeps extends AdminAiAuthDeps {
  supabase?: SupabaseClient | null;
}

export interface HttpHandlerOutcome {
  status: number;
  body: Record<string, unknown>;
}

const SAFE_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const MAX_MESSAGES = 80;

interface DbSessionRow {
  id: string;
  app: string;
  owner_uid: string;
  owner_email: string | null;
  owner_name: string | null;
  role: string;
  title: string;
  message_count: number;
  flagged_count: number;
  last_preview: string;
  memory_summary?: string | null;
  memory?: unknown;
  messages: unknown;
  created_at: string;
  updated_at: string;
}

function toEpochMs(isoOrMs: unknown, fallback = Date.now()): number {
  if (typeof isoOrMs === "number" && Number.isFinite(isoOrMs)) return isoOrMs;
  if (typeof isoOrMs === "string" && isoOrMs.trim()) {
    const t = Date.parse(isoOrMs);
    if (Number.isFinite(t)) return t;
  }
  return fallback;
}

function mapDbRowToSession(row: DbSessionRow): SavedAiChatSession {
  const messages = Array.isArray(row.messages)
    ? (row.messages as SavedAiChatMessage[])
    : [];
  const createdAt = toEpochMs(row.created_at, messages[0]?.createdAt ?? 0);
  const updatedAt = toEpochMs(
    row.updated_at,
    messages[messages.length - 1]?.createdAt ?? createdAt,
  );
  const memory = sanitizeChatSessionMemory(row.memory);
  const memorySummary =
    typeof row.memory_summary === "string" && row.memory_summary.trim()
      ? row.memory_summary.trim()
      : memory?.summary;
  return {
    id: String(row.id),
    app: row.app === "worker" ? "worker" : "admin",
    ownerUid: String(row.owner_uid || ""),
    ...(row.owner_email ? { ownerEmail: String(row.owner_email) } : {}),
    ...(row.owner_name ? { ownerName: String(row.owner_name) } : {}),
    role: String(row.role || "member"),
    title: String(row.title || "AI Session"),
    createdAt,
    updatedAt,
    messageCount: Number.isFinite(row.message_count)
      ? Number(row.message_count)
      : messages.length,
    flaggedCount: Number.isFinite(row.flagged_count) ? Number(row.flagged_count) : 0,
    lastPreview: String(row.last_preview || ""),
    ...(memorySummary ? { memorySummary } : {}),
    ...(memory ? { memory } : {}),
    messages,
  };
}

function sanitizeIncomingMessages(raw: unknown): SavedAiChatMessage[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_MESSAGES) {
    return null;
  }
  const out: SavedAiChatMessage[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const role = rec.role === "assistant" ? "assistant" : rec.role === "user" ? "user" : null;
    const content = typeof rec.content === "string" ? rec.content.slice(0, 12_000) : "";
    if (!role || !content.trim()) continue;
    const msg: SavedAiChatMessage = {
      id: typeof rec.id === "string" && rec.id.trim() ? rec.id.trim().slice(0, 96) : `msg_${out.length}`,
      role,
      content,
      createdAt:
        typeof rec.createdAt === "number" && Number.isFinite(rec.createdAt)
          ? rec.createdAt
          : Date.now(),
    };
    if (typeof rec.provider === "string") msg.provider = rec.provider.slice(0, 64);
    if (typeof rec.model === "string") msg.model = rec.model.slice(0, 80);
    if (rec.mode === "llm" || rec.mode === "local") msg.mode = rec.mode;
    if (Array.isArray(rec.actions)) msg.actions = rec.actions as SavedAiChatMessage["actions"];
    if (rec.draft !== undefined) msg.draft = rec.draft as SavedAiChatMessage["draft"];
    if (Array.isArray(rec.drafts)) msg.drafts = rec.drafts as SavedAiChatMessage["drafts"];
    if (Array.isArray(rec.executedDraftIndexes)) {
      msg.executedDraftIndexes = rec.executedDraftIndexes.filter(
        (n): n is number => typeof n === "number" && Number.isFinite(n),
      );
    }
    if (rec.inputSource === "text" || rec.inputSource === "voice") msg.inputSource = rec.inputSource;
    if (typeof rec.sttProvider === "string") msg.sttProvider = rec.sttProvider.slice(0, 64);
    if (typeof rec.sttModel === "string") msg.sttModel = rec.sttModel.slice(0, 80);
    if (typeof rec.latencyMs === "number" && Number.isFinite(rec.latencyMs)) {
      msg.latencyMs = Math.max(0, Math.round(rec.latencyMs));
    }
    if (Array.isArray(rec.toolCalls)) {
      msg.toolCalls = rec.toolCalls as SavedAiChatMessage["toolCalls"];
    }
    if (rec.feedback === "up" || rec.feedback === "down") msg.feedback = rec.feedback;
    if (typeof rec.feedbackNote === "string" && rec.feedbackNote.trim()) {
      msg.feedbackNote = rec.feedbackNote.trim().slice(0, 1_000);
    }
    out.push(msg);
  }
  return out.length > 0 ? out : null;
}

export async function handleAdminAiSessionsGet(params: {
  authHeader: string | null | undefined;
  searchParams: URLSearchParams;
  deps?: AdminAiSessionsDeps;
}): Promise<HttpHandlerOutcome> {
  const auth = await verifyAdminAiRequest(params.authHeader, params.deps);
  if (!auth.ok) {
    return { status: auth.status, body: { error: auth.error } };
  }

  const sb = getSupabaseServerClient({
    env: params.deps?.env,
    fetchImpl: params.deps?.fetchImpl,
    clientOverride: params.deps?.supabase,
  });
  if (!sb) {
    return {
      status: 200,
      body: { ok: true, configured: false, source: "fallback", sessions: [] },
    };
  }

  const allTeamParam = params.searchParams.get("allTeam");
  const wantAllTeam = allTeamParam === "1" || allTeamParam === "true";
  // ONLY super_admin can audit other team members' sessions
  const allTeam = wantAllTeam && auth.role === "super_admin";
  const rawAppFilter = String(params.searchParams.get("app") || "").trim().toLowerCase();
  const appFilter =
    allTeam && (rawAppFilter === "worker" || rawAppFilter === "admin") ? rawAppFilter : null;
  const flaggedOnly =
    params.searchParams.get("flaggedOnly") === "1" ||
    params.searchParams.get("flaggedOnly") === "true";
  const rawQ = String(params.searchParams.get("q") || "").trim();
  const rawLimit = Number(params.searchParams.get("limit"));
  const limitNum = Math.min(100, Math.max(1, Number.isFinite(rawLimit) && rawLimit > 0 ? Math.round(rawLimit) : allTeam ? 80 : 45));

  try {
    let q = sb
      .from("ai_chat_sessions")
      .select(
        "id, app, owner_uid, owner_email, owner_name, role, title, message_count, flagged_count, last_preview, memory_summary, memory, messages, created_at, updated_at",
      );

    if (!allTeam) {
      q = q.eq("owner_uid", auth.uid).eq("app", "admin");
    } else if (appFilter) {
      q = q.eq("app", appFilter);
    }
    if (flaggedOnly) {
      q = q.gt("flagged_count", 0);
    }
    if (rawQ) {
      const safe = sanitizeIlikeQuery(rawQ);
      if (safe) {
        q = q.or(`title.ilike.%${safe}%,last_preview.ilike.%${safe}%,search_text.ilike.%${safe}%`);
      }
    }

    const { data, error } = await q.order("updated_at", { ascending: false }).limit(limitNum);
    if (error || !Array.isArray(data)) {
      return {
        status: 200,
        body: {
          ok: true,
          configured: true,
          source: "fallback",
          error: error?.message || "Failed reading Supabase sessions.",
          sessions: [],
        },
      };
    }

    const sessions = (data as DbSessionRow[]).map(mapDbRowToSession);
    return {
      status: 200,
      body: { ok: true, configured: true, source: "supabase", sessions },
    };
  } catch (err) {
    return {
      status: 200,
      body: {
        ok: true,
        configured: true,
        source: "fallback",
        error: err instanceof Error ? err.message : "Supabase query failed.",
        sessions: [],
      },
    };
  }
}

export async function handleAdminAiSessionsPost(params: {
  authHeader: string | null | undefined;
  body: unknown;
  deps?: AdminAiSessionsDeps;
}): Promise<HttpHandlerOutcome> {
  const auth = await verifyAdminAiRequest(params.authHeader, params.deps);
  if (!auth.ok) {
    return { status: auth.status, body: { error: auth.error } };
  }

  if (!params.body || typeof params.body !== "object") {
    return { status: 400, body: { error: "Invalid request payload." } };
  }
  const rec = params.body as Record<string, unknown>;
  const id = typeof rec.id === "string" ? rec.id.trim() : "";
  if (!SAFE_ID_RE.test(id)) {
    return { status: 400, body: { error: "Invalid session ID." } };
  }

  const messages = sanitizeIncomingMessages(rec.messages);
  if (!messages) {
    return {
      status: 400,
      body: { error: `messages must be a non-empty array (max ${MAX_MESSAGES} messages).` },
    };
  }

  const sb = getSupabaseServerClient({
    env: params.deps?.env,
    fetchImpl: params.deps?.fetchImpl,
    clientOverride: params.deps?.supabase,
  });
  if (!sb) {
    return {
      status: 200,
      body: { ok: true, configured: false, source: "fallback", id },
    };
  }

  try {
    const existingRes = await sb
      .from("ai_chat_sessions")
      .select("id, owner_uid, owner_email, owner_name, role, app, created_at")
      .eq("id", id)
      .maybeSingle();

    const existing = existingRes?.data as {
      id: string;
      owner_uid: string;
      owner_email?: string | null;
      owner_name?: string | null;
      role?: string;
      app?: string;
      created_at?: string;
    } | null;

    if (existing && existing.owner_uid !== auth.uid && auth.role !== "super_admin") {
      return {
        status: 403,
        body: { error: "Forbidden: You cannot modify another user's AI session." },
      };
    }

    const firstUser = messages.find((m) => m.role === "user" && m.content.trim().length > 0);
    const derivedTitle =
      typeof rec.title === "string" && rec.title.trim()
        ? rec.title.trim().slice(0, 120)
        : firstUser
          ? firstUser.content.replace(/\s+/g, " ").trim().slice(0, 64)
          : "New AI Session";
    const lastMsg = messages[messages.length - 1]!;
    const flaggedCount = messages.filter((m) => m.feedback === "down").length;
    const lastPreview = lastMsg.content.replace(/\s+/g, " ").trim().slice(0, 120);
    const createdAtMs =
      typeof rec.createdAt === "number" && Number.isFinite(rec.createdAt)
        ? rec.createdAt
        : existing?.created_at
          ? toEpochMs(existing.created_at)
          : messages[0]?.createdAt ?? Date.now();
    const updatedAtMs = Math.max(createdAtMs, lastMsg.createdAt || Date.now());

    const ownerName =
      existing && auth.role === "super_admin" && existing.owner_uid !== auth.uid
        ? existing.owner_name ?? null
        : typeof rec.ownerName === "string" && rec.ownerName.trim()
          ? rec.ownerName.trim().slice(0, 120)
          : null;

    const ownerUid = existing ? existing.owner_uid : auth.uid;
    const ownerEmail =
      existing && existing.owner_uid !== auth.uid
        ? existing.owner_email ?? null
        : auth.email;
    const sessionRole =
      existing && existing.owner_uid !== auth.uid
        ? existing.role || "member"
        : auth.role;
    const sessionApp = existing?.app === "worker" && auth.role === "super_admin" ? "worker" : "admin";

    const explicitMemoryReset =
      rec.memory === null ||
      (rec.memory !== undefined &&
        typeof rec.memory === "object" &&
        !Array.isArray(rec.memory) &&
        Object.keys(rec.memory as Record<string, unknown>).length === 0);
    const incomingMemory = explicitMemoryReset ? undefined : sanitizeChatSessionMemory(rec.memory);
    const derivedMemory = explicitMemoryReset
      ? null
      : extractChatSessionMemory(messages, incomingMemory);
    const memorySummary = explicitMemoryReset
      ? ""
      : typeof rec.memorySummary === "string" && rec.memorySummary.trim()
        ? rec.memorySummary.trim().slice(0, 500)
        : (derivedMemory?.summary ?? "").slice(0, 500);

    const searchText = buildBilingualSearchText([
      derivedTitle,
      lastPreview,
      ownerName,
      ownerEmail,
      memorySummary,
      ...(derivedMemory?.facts ?? []),
      ...(derivedMemory?.pinnedNotes ?? []),
      ...messages.map((m) => `${m.content} ${m.feedbackNote || ""}`),
    ]);

    const { error } = await sb.from("ai_chat_sessions").upsert(
      {
        id,
        app: sessionApp,
        owner_uid: ownerUid,
        owner_email: ownerEmail,
        owner_name: ownerName,
        role: sessionRole,
        title: derivedTitle,
        message_count: messages.length,
        flagged_count: flaggedCount,
        last_preview: lastPreview,
        memory_summary: memorySummary,
        memory: derivedMemory ?? {},
        messages,
        search_text: searchText,
        created_at: new Date(createdAtMs).toISOString(),
        updated_at: new Date(updatedAtMs).toISOString(),
      },
      { onConflict: "id" },
    );

    if (error) {
      return {
        status: 200,
        body: { ok: true, configured: true, source: "fallback", error: error.message, id },
      };
    }

    return {
      status: 200,
      body: { ok: true, configured: true, source: "supabase", id },
    };
  } catch (err) {
    return {
      status: 200,
      body: {
        ok: true,
        configured: true,
        source: "fallback",
        error: err instanceof Error ? err.message : "Failed saving AI session.",
        id,
      },
    };
  }
}

export async function handleAdminAiSessionsDelete(params: {
  authHeader: string | null | undefined;
  searchParams: URLSearchParams;
  deps?: AdminAiSessionsDeps;
}): Promise<HttpHandlerOutcome> {
  const auth = await verifyAdminAiRequest(params.authHeader, params.deps);
  if (!auth.ok) {
    return { status: auth.status, body: { error: auth.error } };
  }

  const id = String(params.searchParams.get("id") || "").trim();
  if (!SAFE_ID_RE.test(id)) {
    return { status: 400, body: { error: "Missing or invalid session id." } };
  }

  const sb = getSupabaseServerClient({
    env: params.deps?.env,
    fetchImpl: params.deps?.fetchImpl,
    clientOverride: params.deps?.supabase,
  });
  if (!sb) {
    return {
      status: 200,
      body: { ok: true, configured: false, source: "fallback", id },
    };
  }

  try {
    const existingRes = await sb
      .from("ai_chat_sessions")
      .select("id, owner_uid")
      .eq("id", id)
      .maybeSingle();
    const existing = existingRes?.data as { id: string; owner_uid: string } | null;

    if (existing && existing.owner_uid !== auth.uid && auth.role !== "super_admin") {
      return {
        status: 403,
        body: { error: "Forbidden: You cannot delete another user's AI session." },
      };
    }

    const delQ =
      auth.role === "super_admin"
        ? sb.from("ai_chat_sessions").delete().eq("id", id)
        : sb.from("ai_chat_sessions").delete().eq("id", id).eq("owner_uid", auth.uid);

    const { error } = await delQ;
    if (error) {
      return {
        status: 200,
        body: { ok: true, configured: true, source: "fallback", error: error.message, id },
      };
    }

    return {
      status: 200,
      body: { ok: true, configured: true, source: "supabase", id },
    };
  } catch (err) {
    return {
      status: 200,
      body: {
        ok: true,
        configured: true,
        source: "fallback",
        error: err instanceof Error ? err.message : "Delete failed.",
        id,
      },
    };
  }
}
