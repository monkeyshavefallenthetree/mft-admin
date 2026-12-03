"use client";

import {
  collection,
  deleteDoc,
  doc,
  getDocs,
  limit,
  query,
  setDoc,
  where,
} from "firebase/firestore";
import { auth, db } from "@/lib/firebase";
import type {
  AdminAiAction,
  AdminAiDraft,
  AdminAiToolCallDiagnostic,
} from "@/lib/admin/adminAiTypes";
import type { AdminRole } from "@/lib/admin/nav";
import {
  extractChatSessionMemory,
  sanitizeChatSessionMemory,
  type ChatSessionMemory,
} from "@/lib/admin/aiChatMemory";

export const AI_CHAT_SESSIONS_COLLECTION = "aiChatSessions";
const MAX_LOCAL_SESSIONS = 40;
const MAX_MESSAGES_PER_SESSION = 60;

export interface SavedAiChatMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  createdAt: number;
  provider?: string;
  model?: string;
  mode?: "llm" | "local";
  actions?: AdminAiAction[];
  draft?: AdminAiDraft | null;
  drafts?: AdminAiDraft[];
  executedDraftIndexes?: number[];
  inputSource?: "text" | "voice";
  sttProvider?: string;
  sttModel?: string;
  latencyMs?: number;
  toolCalls?: AdminAiToolCallDiagnostic[];
  feedback?: "up" | "down";
  feedbackNote?: string;
}

export interface SavedAiChatSession {
  id: string;
  app: "admin" | "worker";
  ownerUid: string;
  ownerEmail?: string;
  ownerName?: string;
  role: AdminRole | string;
  title: string;
  createdAt: number;
  updatedAt: number;
  messageCount: number;
  flaggedCount: number;
  lastPreview: string;
  memorySummary?: string;
  memory?: ChatSessionMemory | null;
  messages: SavedAiChatMessage[];
}

export function stripUndefinedDeep<T>(value: T): T {
  if (value === null || value === undefined) return value;
  if (Array.isArray(value)) {
    return value
      .filter((item) => item !== undefined)
      .map((item) => stripUndefinedDeep(item)) as unknown as T;
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (v === undefined) continue;
      out[k] = stripUndefinedDeep(v);
    }
    return out as T;
  }
  return value;
}

export function archiveStorageKey(uid: string, role: string): string {
  return `mft_admin_ai_sessions_v2_${uid}_${role}`;
}

export function legacyStorageKey(uid: string, role: string): string {
  return `mft_admin_ai_v1_${uid}_${role}`;
}

export function createNewSessionId(prefix = "adm"): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `${prefix}_${Date.now()}_${rand}`;
}

export function buildSessionSummaryTitle(messages: SavedAiChatMessage[]): string {
  const firstUser = messages.find((m) => m.role === "user" && m.content.trim().length > 0);
  if (!firstUser) return "New AI Session";
  const singleLine = firstUser.content.replace(/\s+/g, " ").trim();
  return singleLine.length > 64 ? `${singleLine.slice(0, 61)}…` : singleLine;
}

export function buildSavedSessionObject(params: {
  id: string;
  ownerUid: string;
  ownerEmail?: string;
  ownerName?: string;
  role: AdminRole;
  createdAt?: number;
  existingMemory?: ChatSessionMemory | null;
  memoryOverride?: ChatSessionMemory | null;
  messages: SavedAiChatMessage[];
}): SavedAiChatSession {
  const trimmedMessages = params.messages.slice(-MAX_MESSAGES_PER_SESSION);
  const now = Date.now();
  const createdAt = params.createdAt ?? (trimmedMessages[0]?.createdAt || now);
  const lastMsg = trimmedMessages[trimmedMessages.length - 1];
  const flaggedCount = trimmedMessages.filter((m) => m.feedback === "down").length;
  const lastPreview = lastMsg
    ? lastMsg.content.replace(/\s+/g, " ").trim().slice(0, 120)
    : "";
  const memory =
    params.memoryOverride !== undefined
      ? params.memoryOverride
      : extractChatSessionMemory(trimmedMessages, params.existingMemory);

  return stripUndefinedDeep({
    id: params.id,
    app: "admin",
    ownerUid: params.ownerUid,
    ...(params.ownerEmail ? { ownerEmail: params.ownerEmail } : {}),
    ...(params.ownerName ? { ownerName: params.ownerName } : {}),
    role: params.role,
    title: buildSessionSummaryTitle(trimmedMessages),
    createdAt,
    updatedAt: lastMsg?.createdAt ?? now,
    messageCount: trimmedMessages.length,
    flaggedCount,
    lastPreview,
    memorySummary: memory?.summary ?? "",
    memory: memory ?? null,
    messages: trimmedMessages,
  });
}

export function loadLocalAdminSessions(uid: string, role: AdminRole): SavedAiChatSession[] {
  if (typeof window === "undefined" || !uid) return [];
  try {
    const key = archiveStorageKey(uid, role);
    const raw = window.localStorage.getItem(key);
    if (raw) {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        return parsed
          .filter((s): s is SavedAiChatSession => Boolean(s && typeof s === "object" && Array.isArray((s as SavedAiChatSession).messages)))
          .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
          .slice(0, MAX_LOCAL_SESSIONS);
      }
    }

    // One-time migration from legacy single-session v1 key
    const legacyRaw = window.localStorage.getItem(legacyStorageKey(uid, role));
    if (legacyRaw) {
      const legacyParsed = JSON.parse(legacyRaw) as unknown;
      if (Array.isArray(legacyParsed) && legacyParsed.length > 0) {
        const migrated = buildSavedSessionObject({
          id: createNewSessionId("adm_migrated"),
          ownerUid: uid,
          role,
          messages: legacyParsed as SavedAiChatMessage[],
        });
        saveLocalAdminSessions(uid, role, [migrated]);
        return [migrated];
      }
    }
  } catch {
    /* ignore storage parse errors */
  }
  return [];
}

export function saveLocalAdminSessions(
  uid: string,
  role: AdminRole,
  sessions: SavedAiChatSession[],
): void {
  if (typeof window === "undefined" || !uid) return;
  try {
    const clean = sessions
      .slice()
      .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
      .slice(0, MAX_LOCAL_SESSIONS);
    window.localStorage.setItem(archiveStorageKey(uid, role), JSON.stringify(clean));
  } catch {
    /* quota/storage disabled */
  }
}

export function upsertLocalAdminSession(
  uid: string,
  role: AdminRole,
  session: SavedAiChatSession,
): SavedAiChatSession[] {
  const existing = loadLocalAdminSessions(uid, role).filter((s) => s.id !== session.id);
  const next = [session, ...existing]
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
    .slice(0, MAX_LOCAL_SESSIONS);
  saveLocalAdminSessions(uid, role, next);
  return next;
}

export function removeLocalAdminSession(
  uid: string,
  role: AdminRole,
  sessionId: string,
): SavedAiChatSession[] {
  const next = loadLocalAdminSessions(uid, role).filter((s) => s.id !== sessionId);
  saveLocalAdminSessions(uid, role, next);
  return next;
}

export async function saveAdminAiSessionToCloud(session: SavedAiChatSession): Promise<void> {
  if (!session.ownerUid || session.messages.length === 0) return;
  const clean = stripUndefinedDeep(session);

  if (typeof window !== "undefined") {
    try {
      const token = await auth.currentUser?.getIdToken();
      if (token) {
        const res = await fetch("/api/ai/admin/sessions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify(clean),
        });
        if (res.ok) {
          const json = (await res.json().catch(() => null)) as {
            ok?: boolean;
            configured?: boolean;
            source?: string;
          } | null;
          if (json?.ok && json.configured && json.source === "supabase") {
            return;
          }
        }
      }
    } catch {
      /* fall through to Firestore fallback */
    }
  }

  try {
    await setDoc(doc(db, AI_CHAT_SESSIONS_COLLECTION, session.id), clean, { merge: true });
  } catch {
    /* offline or Firestore rules not yet deployed; localStorage archive still preserved */
  }
}

export async function listAdminAiSessionsFromCloud(
  ownerUid: string,
  opts?: { allTeam?: boolean; appFilter?: "all" | "admin" | "worker"; q?: string; flaggedOnly?: boolean },
): Promise<SavedAiChatSession[]> {
  if (!ownerUid) return [];

  if (typeof window !== "undefined") {
    try {
      const token = await auth.currentUser?.getIdToken();
      if (token) {
        const sp = new URLSearchParams();
        if (opts?.allTeam) sp.set("allTeam", "1");
        if (opts?.appFilter && opts.appFilter !== "all") sp.set("app", opts.appFilter);
        if (opts?.flaggedOnly) sp.set("flaggedOnly", "1");
        if (opts?.q?.trim()) sp.set("q", opts.q.trim());
        const qs = sp.toString();
        const res = await fetch(`/api/ai/admin/sessions${qs ? `?${qs}` : ""}`, {
          method: "GET",
          headers: { Authorization: `Bearer ${token}` },
        });
        if (res.ok) {
          const json = (await res.json().catch(() => null)) as {
            ok?: boolean;
            configured?: boolean;
            source?: string;
            sessions?: SavedAiChatSession[];
          } | null;
          if (
            json?.ok &&
            json.configured &&
            json.source === "supabase" &&
            Array.isArray(json.sessions)
          ) {
            return json.sessions;
          }
        }
      }
    } catch {
      /* fall through to Firestore fallback */
    }
  }

  try {
    const ref = collection(db, AI_CHAT_SESSIONS_COLLECTION);
    // Single-field query avoids composite index requirement
    const q = opts?.allTeam
      ? query(ref, limit(80))
      : query(ref, where("ownerUid", "==", ownerUid), limit(45));
    const snap = await getDocs(q);
    const items: SavedAiChatSession[] = [];
    snap.forEach((d) => {
      const data = d.data() as Partial<SavedAiChatSession>;
      if (!data || !Array.isArray(data.messages)) return;
      const mem = sanitizeChatSessionMemory(data.memory);
      const memSummary =
        typeof data.memorySummary === "string" && data.memorySummary.trim()
          ? data.memorySummary.trim()
          : mem?.summary;
      items.push({
        id: d.id,
        app: data.app === "worker" ? "worker" : "admin",
        ownerUid: String(data.ownerUid ?? ""),
        ...(data.ownerEmail ? { ownerEmail: String(data.ownerEmail) } : {}),
        ...(data.ownerName ? { ownerName: String(data.ownerName) } : {}),
        role: String(data.role ?? "member"),
        title: String(data.title || "AI Session"),
        createdAt: Number(data.createdAt || 0),
        updatedAt: Number(data.updatedAt || 0),
        messageCount: Number(data.messageCount ?? data.messages.length),
        flaggedCount: Number(data.flaggedCount ?? 0),
        lastPreview: String(data.lastPreview ?? ""),
        ...(memSummary ? { memorySummary: memSummary } : {}),
        ...(mem ? { memory: mem } : {}),
        messages: data.messages as SavedAiChatMessage[],
      });
    });
    return items.sort((a, b) => b.updatedAt - a.updatedAt);
  } catch {
    return [];
  }
}

export async function deleteAdminAiSessionFromCloud(sessionId: string): Promise<void> {
  if (!sessionId) return;

  if (typeof window !== "undefined") {
    try {
      const token = await auth.currentUser?.getIdToken();
      if (token) {
        const res = await fetch(
          `/api/ai/admin/sessions?id=${encodeURIComponent(sessionId)}`,
          {
            method: "DELETE",
            headers: { Authorization: `Bearer ${token}` },
          },
        );
        if (res.ok) {
          const json = (await res.json().catch(() => null)) as {
            ok?: boolean;
            configured?: boolean;
            source?: string;
          } | null;
          if (json?.ok && json.configured && json.source === "supabase") {
            return;
          }
        }
      }
    } catch {
      /* fall through to Firestore fallback */
    }
  }

  try {
    await deleteDoc(doc(db, AI_CHAT_SESSIONS_COLLECTION, sessionId));
  } catch {
    /* ignore */
  }
}

export function exportSessionsDebugJson(sessions: SavedAiChatSession[], filenamePrefix = "mft-ai-chat-review"): void {
  if (typeof window === "undefined" || sessions.length === 0) return;
  const payload = {
    exportedAt: new Date().toISOString(),
    totalSessions: sessions.length,
    totalFlaggedMessages: sessions.reduce((sum, s) => sum + (s.flaggedCount ?? 0), 0),
    sessions,
  };
  const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `${filenamePrefix}-${new Date().toISOString().slice(0, 10)}.json`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}
