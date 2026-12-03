/**
 * Core HTTP handler logic for `GET /api/ai/admin` and `POST /api/ai/admin`.
 * Extracted from `route.ts` so Next.js route exports remain strict while unit tests
 * can exercise the full request lifecycle (auth, rate limit, role isolation, fallback, sanitization).
 */

import {
  formatChatMemoryForPrompt,
  sanitizeChatSessionMemory,
} from "@/lib/admin/aiChatMemory";
import type {
  AdminAiChatResponse,
  AdminAiDialect,
  AdminAiHistoryTurn,
  AdminAiStatusResponse,
} from "@/lib/admin/adminAiTypes";
import {
  callAiGatewayWithTools,
  extractMftActionsBlock,
  getActiveProviderHint,
  getConfiguredAiProviders,
} from "@/lib/server/aiGateway";
import { verifyAdminAiRequest } from "@/lib/server/adminAiAuth";
import {
  loadAdminAiContext,
  serializeAdminContext,
  type AdminAiWorkspaceContext,
} from "@/lib/server/adminAiContext";
import {
  createAdminAiToolExecutor,
  getAdminAiToolDefinitions,
} from "@/lib/server/adminAiTools";
import {
  buildAdminSystemPrompt,
  parseAgentDraftsFromPrompt,
  resolveConversationContextCarryover,
  runAdminAiLocal,
  sanitizeAdminAiActions,
  sanitizeAdminAiDrafts,
} from "@/lib/server/adminAiLocal";
import {
  createFirestoreRestClient,
  type ServerFirestoreClient,
} from "@/lib/server/firestoreRest";

function detectDeepAnalyticalQuery(message: string): boolean {
  const clean = message.trim();
  if (clean.length >= 110) return true;
  return (
    /\b(executive|comprehensive|compare|comparison|audit|full\s*report|combined|scorecard|activity\s*log|client\s*portal|leads?|submissions?|both|everything|all\s*departments)\b/i.test(
      clean,
    ) ||
    /(تقرير\s*شامل|ملخص\s*تنفيذي|تقرير\s*متكامل|تقرير\s*عام|قارن|مقارنة|تحليل|كل\s*حاجة|الكل|مين\s*عدل|مين\s*غير|سجل\s*النشاط|بورتال|ليدز|طلبات\s*العملاء|تقييم\s*موظف)/.test(
      clean,
    )
  );
}

const MAX_MESSAGE_CHARS = 2_000;
const MAX_HISTORY_TURNS = 12;
const MAX_HISTORY_TURN_CHARS = 1_200;
const RATE_LIMIT_PER_MIN = 25;
const RATE_LIMIT_PER_DAY = 250;

export interface RateLimitBucket {
  minuteStartMs: number;
  minuteCount: number;
  dayKey: string;
  dayCount: number;
}

export class AdminAiRateLimiter {
  private buckets = new Map<string, RateLimitBucket>();

  check(uid: string, nowMs = Date.now()): { allowed: boolean; retryAfterSec?: number } {
    const dayKey = new Date(nowMs).toISOString().slice(0, 10);
    const cur = this.buckets.get(uid);
    if (!cur) {
      this.buckets.set(uid, {
        minuteStartMs: nowMs,
        minuteCount: 1,
        dayKey,
        dayCount: 1,
      });
      return { allowed: true };
    }

    if (cur.dayKey !== dayKey) {
      cur.dayKey = dayKey;
      cur.dayCount = 0;
    }
    if (nowMs - cur.minuteStartMs >= 60_000) {
      cur.minuteStartMs = nowMs;
      cur.minuteCount = 0;
    }

    if (cur.minuteCount >= RATE_LIMIT_PER_MIN) {
      const retryAfterSec = Math.max(1, Math.ceil((cur.minuteStartMs + 60_000 - nowMs) / 1000));
      return { allowed: false, retryAfterSec };
    }
    if (cur.dayCount >= RATE_LIMIT_PER_DAY) {
      return { allowed: false, retryAfterSec: 3600 };
    }

    cur.minuteCount += 1;
    cur.dayCount += 1;
    return { allowed: true };
  }

  reset(): void {
    this.buckets.clear();
  }
}

export const defaultAdminAiRateLimiter = new AdminAiRateLimiter();

export interface AdminAiHandlerDeps {
  fetchImpl?: typeof fetch;
  env?: Record<string, string | undefined>;
  firestore?: ServerFirestoreClient;
  rateLimiter?: AdminAiRateLimiter;
  nowMs?: number;
}

export interface HandlerHttpResult {
  status: number;
  body: Record<string, unknown>;
  headers?: Record<string, string>;
}

function sanitizeHistory(raw: unknown): AdminAiHistoryTurn[] {
  if (!Array.isArray(raw)) return [];
  const out: AdminAiHistoryTurn[] = [];
  for (const item of raw.slice(-MAX_HISTORY_TURNS)) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const role = rec.role === "assistant" ? "assistant" : rec.role === "user" ? "user" : null;
    const content = typeof rec.content === "string" ? rec.content.trim().slice(0, MAX_HISTORY_TURN_CHARS) : "";
    if (role && content) {
      out.push({ role, content });
    }
  }
  return out;
}

export async function handleAdminAiGet(
  authHeader: string | null | undefined,
  deps: AdminAiHandlerDeps = {},
): Promise<HandlerHttpResult> {
  const authRes = await verifyAdminAiRequest(authHeader, {
    fetchImpl: deps.fetchImpl,
    env: deps.env,
  });
  if (!authRes.ok) {
    return { status: authRes.status, body: { ok: false, error: authRes.error } };
  }

  const providers = getConfiguredAiProviders(deps.env);
  const activeProvider = getActiveProviderHint(deps.env);
  const res: AdminAiStatusResponse = {
    ok: true,
    role: authRes.role,
    providers,
    activeProvider,
    localFallbackReady: true,
  };
  return { status: 200, body: res as unknown as Record<string, unknown> };
}

export async function handleAdminAiPost(
  authHeader: string | null | undefined,
  rawBody: unknown,
  deps: AdminAiHandlerDeps = {},
): Promise<HandlerHttpResult> {
  const authRes = await verifyAdminAiRequest(authHeader, {
    fetchImpl: deps.fetchImpl,
    env: deps.env,
  });
  if (!authRes.ok) {
    return { status: authRes.status, body: { ok: false, error: authRes.error } };
  }

  const nowMs = deps.nowMs ?? Date.now();
  const limiter = deps.rateLimiter ?? defaultAdminAiRateLimiter;
  const limitCheck = limiter.check(authRes.uid, nowMs);
  if (!limitCheck.allowed) {
    return {
      status: 429,
      headers: limitCheck.retryAfterSec ? { "Retry-After": String(limitCheck.retryAfterSec) } : undefined,
      body: {
        ok: false,
        error: "Rate limit exceeded. Please wait a moment before sending another AI request.",
      },
    };
  }

  const bodyObj = (rawBody && typeof rawBody === "object" && !Array.isArray(rawBody)
    ? rawBody
    : {}) as Record<string, unknown>;
  const message = typeof bodyObj.message === "string" ? bodyObj.message.trim() : "";
  if (!message || message.length > MAX_MESSAGE_CHARS) {
    return {
      status: 400,
      body: {
        ok: false,
        error: `Message must be between 1 and ${MAX_MESSAGE_CHARS} characters.`,
      },
    };
  }

  const history = sanitizeHistory(bodyObj.history);
  const pathname = typeof bodyObj.pathname === "string" ? bodyObj.pathname.trim().slice(0, 120) : "/admin";
  const rawDialect = typeof bodyObj.dialect === "string" ? bodyObj.dialect.trim() : "";
  const dialect: AdminAiDialect | undefined =
    rawDialect === "ar-EG" || rawDialect === "ar-SA" || rawDialect === "en-US"
      ? rawDialect
      : undefined;
  const voiceMode = bodyObj.voiceMode === true;

  const reqStartMs = Date.now();
  const firestoreClient =
    deps.firestore ??
    (authRes.idToken ? createFirestoreRestClient(authRes.idToken, deps.fetchImpl ?? fetch) : null);

  const ctx: AdminAiWorkspaceContext = await loadAdminAiContext({
    role: authRes.role,
    actorUid: authRes.uid,
    actorEmail: authRes.email,
    pathname,
    idToken: authRes.idToken,
    firestore: firestoreClient ?? undefined,
    env: deps.env,
    nowMs,
    fetchImpl: deps.fetchImpl,
  });

  const carryover = resolveConversationContextCarryover(message, history, ctx.todayCairoYmd);
  const sessionMemory = sanitizeChatSessionMemory(bodyObj.sessionMemory);
  const sessionMemoryBlock = formatChatMemoryForPrompt(sessionMemory);
  const effectiveInheritedRange =
    carryover.inheritedDateRange ??
    (sessionMemory?.activeDateRange
      ? {
          fromDate: sessionMemory.activeDateRange.fromDate,
          toDate: sessionMemory.activeDateRange.toDate,
          label:
            sessionMemory.activeDateRange.label ||
            `${sessionMemory.activeDateRange.fromDate} → ${sessionMemory.activeDateRange.toDate}`,
        }
      : null);

  const activeContextHint =
    !carryover.currentDateRange && effectiveInheritedRange
      ? `Inherited active date window from recent turn: ${effectiveInheritedRange.fromDate} → ${effectiveInheritedRange.toDate} (${effectiveInheritedRange.label}). Treat short follow-up questions about HR, attendance, payroll, tasks, or workload as scoped to THIS exact date range (call get_hr_and_payroll_summary with scope="period_attendance" or "period_payroll" and fromDate="${effectiveInheritedRange.fromDate}", toDate="${effectiveInheritedRange.toDate}", or search_tasks with that window, AND include startDate="${effectiveInheritedRange.fromDate}" and endDate="${effectiveInheritedRange.toDate}" on any generate_report draft).`
      : undefined;

  const serializedContext = serializeAdminContext(ctx, 7_200);
  const systemPrompt = buildAdminSystemPrompt(authRes.role, serializedContext, {
    dialect,
    voiceMode,
    activeContextHint,
    sessionMemoryBlock: sessionMemoryBlock || undefined,
  });

  const providers = getConfiguredAiProviders(deps.env);
  const anyExternalConfigured = providers.some((p) => p.configured);

  const tools = getAdminAiToolDefinitions(authRes.role);
  const baseExecuteTool = createAdminAiToolExecutor(ctx, firestoreClient, { env: deps.env });
  const recordedToolCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const executeTool: typeof baseExecuteTool = async (name, args) => {
    if (recordedToolCalls.length < 12) {
      recordedToolCalls.push({ name, args });
    }
    return baseExecuteTool(name, args);
  };

  const memoryFallbackHistory: AdminAiHistoryTurn[] =
    !carryover.inheritedDateRange && sessionMemory?.activeDateRange
      ? [
          {
            role: "user",
            content: `${sessionMemory.activeDateRange.fromDate} → ${sessionMemory.activeDateRange.toDate}`,
          },
          ...history,
        ]
      : history;

  const isDeepQuery = detectDeepAnalyticalQuery(message);
  const gatewayRes = await callAiGatewayWithTools(
    {
      systemPrompt,
      messages: [...history, { role: "user", content: message }],
      tools,
      executeTool,
      maxToolRounds: isDeepQuery ? 5 : 4,
      maxTokens: isDeepQuery ? 3_072 : 2_048,
      temperature: 0.25,
      reasoningTier: isDeepQuery ? "deep" : "standard",
    },
    {
      fetchImpl: deps.fetchImpl,
      env: deps.env,
    },
  );

  if (gatewayRes.ok && gatewayRes.text) {
    const { cleanReply, parsed } = extractMftActionsBlock(gatewayRes.text);
    let sanitizedActions = sanitizeAdminAiActions(parsed?.actions, authRes.role);
    let sanitizedDrafts = sanitizeAdminAiDrafts(
      parsed?.drafts,
      parsed?.draft,
      authRes.role,
      ctx,
      message,
      memoryFallbackHistory,
    );

    // CRITICAL FALLBACK: If the user asked for task(s), reports, projects, accounts, or approvals
    // and the external LLM replied in plain text (or with malformed JSON) without emitting valid
    // structured draft(s), synthesize the confirmed interactive card(s) automatically!
    if (sanitizedDrafts.length === 0) {
      sanitizedDrafts = parseAgentDraftsFromPrompt(message, ctx, memoryFallbackHistory);
      if (sanitizedDrafts.length > 0 && sanitizedActions.length === 0) {
        const firstDraft = sanitizedDrafts[0];
        const fallbackHref =
          firstDraft.type === "generate_report"
            ? authRes.role === "ops_admin"
              ? { label: "My Workspace", href: "/admin/workspace", kind: "navigate" as const }
              : { label: "Reports", href: "/admin/reports", kind: "navigate" as const }
            : firstDraft.type === "review_exception"
              ? { label: "Exceptions", href: "/admin/exceptions?status=pending", kind: "filter" as const }
              : firstDraft.type === "review_worker"
                ? { label: "Workers", href: "/admin/workers?status=pending", kind: "filter" as const }
                : authRes.role === "ops_admin"
                  ? { label: "My Tasks", href: "/admin/workspace?tab=tasks", kind: "navigate" as const }
                  : { label: "All Tasks", href: "/admin/tasks", kind: "navigate" as const };
        sanitizedActions = sanitizeAdminAiActions([fallbackHref], authRes.role);
      }
    }

    const payload: AdminAiChatResponse = {
      ok: true,
      reply: cleanReply || gatewayRes.text,
      provider: gatewayRes.provider,
      model: gatewayRes.model,
      mode: "llm",
      role: authRes.role,
      actions: sanitizedActions,
      draft: sanitizedDrafts[0] ?? null,
      drafts: sanitizedDrafts,
      diagnostics: {
        latencyMs: Math.max(0, Date.now() - reqStartMs),
        toolCalls: recordedToolCalls,
      },
      setupHint: false,
    };
    return { status: 200, body: payload as unknown as Record<string, unknown> };
  }

  // Seamless deterministic local fallback (works with 0 keys or when all external providers soft-fail)
  if (gatewayRes.attempts.length > 0) {
    console.warn(
      "[AdminAI] External providers fell back to local:",
      JSON.stringify(gatewayRes.attempts),
    );
  }

  const localRes = runAdminAiLocal(message, ctx, { dialect, voiceMode, history: memoryFallbackHistory });
  const localDrafts = sanitizeAdminAiDrafts(
    localRes.drafts,
    localRes.draft,
    authRes.role,
    ctx,
    message,
    memoryFallbackHistory,
  );
  const payload: AdminAiChatResponse = {
    ok: true,
    reply: localRes.reply,
    provider: "local",
    model: "mft-local-studio",
    mode: "local",
    role: authRes.role,
    actions: sanitizeAdminAiActions(localRes.actions, authRes.role),
    draft: localDrafts[0] ?? null,
    drafts: localDrafts,
    diagnostics: {
      latencyMs: Math.max(0, Date.now() - reqStartMs),
      toolCalls: recordedToolCalls,
    },
    setupHint: !anyExternalConfigured,
  };
  return { status: 200, body: payload as unknown as Record<string, unknown> };
}
