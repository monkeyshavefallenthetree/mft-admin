/**
 * Shared Multi-Provider Free AI Gateway (zero external npm dependencies; native fetch).
 *
 * Supported providers & default fallback chain (overridable via `AI_PROVIDER_ORDER`):
 *   1. custom     — Any OpenAI-compatible server (`AI_BASE_URL` + `AI_MODEL` + optional `AI_API_KEY`)
 *   2. opencode   — OpenCode Zen (`OPENCODE_API_KEY` or `OPENCODE_ALLOW_PUBLIC=1`)
 *   3. gemini     — Google Gemini (`GEMINI_API_KEY`, 1M context, `generativelanguage.googleapis.com/v1beta`,
 *                   default `gemini-3.1-flash-lite` -> `gemini-3.5-flash-lite` -> `gemini-flash-lite-latest` -> `gemini-3-flash-preview`)
 *   4. groq       — Groq Free Tier (`GROQ_API_KEY`, tool turns: `openai/gpt-oss-120b`/`20b` with `reasoning_effort: "low"`;
 *                   non-tool fallback adds `qwen/qwen3.8-27b` — NEVER passes `tools` to any `qwen*` model!)
 *   5. openrouter — OpenRouter Free Tier (`OPENROUTER_API_KEY`, default `openrouter/free`)
 *   6. local      — Caller's deterministic local engine when zero keys or all providers soft-fail
 */

import type { AdminAiProviderInfo } from "@/lib/admin/adminAiTypes";

export type AiProviderId = "custom" | "opencode" | "groq" | "gemini" | "openrouter";

export interface AiGatewayMessage {
  role: "user" | "assistant";
  content: string;
}

export interface AiGatewayInput {
  systemPrompt: string;
  messages: AiGatewayMessage[];
  /** Default 2048 (capped safely on Groq to avoid 8K TPM spikes). */
  maxTokens?: number;
  /** Default 0.25 (avoid exact 0 on reasoning/OSS models). */
  temperature?: number;
}

export interface AiToolParameterProperty {
  type: "string" | "number" | "boolean" | "array";
  description: string;
  enum?: string[];
  items?: { type: "string" | "number" | "boolean" };
}

export interface AiToolDefinition {
  name: string;
  description: string;
  parameters: {
    type: "object";
    properties: Record<string, AiToolParameterProperty>;
    required?: string[];
  };
}

export interface AiToolCallRecord {
  name: string;
  args: Record<string, unknown>;
}

export interface AiToolGatewayInput extends AiGatewayInput {
  tools?: AiToolDefinition[];
  executeTool?: (name: string, args: Record<string, unknown>) => Promise<unknown>;
  /** Maximum tool-calling rounds before forcing a final synthesis turn (capped at 5). */
  maxToolRounds?: number;
  /** Reasoning tier: "deep" prioritizes stronger models for multi-domain analysis. */
  reasoningTier?: "standard" | "deep";
}

export interface AiAttemptLog {
  provider: AiProviderId;
  model: string;
  ok: boolean;
  status?: number;
  reason?: string;
}

export interface AiGatewayResult {
  ok: boolean;
  provider: AiProviderId | "local";
  model: string;
  text: string;
  attempts: AiAttemptLog[];
}

export interface AiToolGatewayResult extends AiGatewayResult {
  toolCallsExecuted: AiToolCallRecord[];
}

export interface AiGatewayDeps {
  fetchImpl?: typeof fetch;
  env?: Record<string, string | undefined>;
  timeoutMs?: number;
}

const DEFAULT_PROVIDER_ORDER: AiProviderId[] = [
  "custom",
  "opencode",
  "gemini",
  "groq",
  "openrouter",
];

export const GEMINI_DEFAULT_MODELS = [
  "gemini-3.8-flash",
  "gemini-2.5-flash",
  "gemini-3.5-flash-lite",
  "gemini-3.1-flash-lite",
  "gemini-flash-lite-latest",
  "gemini-3-flash-preview",
] as const;

export const GEMINI_DEEP_MODELS = [
  "gemini-3.8-flash",
  "gemini-2.5-pro",
  "gemini-2.5-flash",
  "gemini-3.5-flash-lite",
  "gemini-3.1-flash-lite",
  "gemini-flash-lite-latest",
] as const;

export const GROQ_TOOL_MODELS = [
  "openai/gpt-oss-120b",
  "openai/gpt-oss-20b",
] as const;

export const GROQ_SYNTHESIS_MODELS = [
  "openai/gpt-oss-120b",
  "qwen/qwen3.8-27b",
  "openai/gpt-oss-20b",
] as const;

const VALID_PROVIDERS = new Set<AiProviderId>(DEFAULT_PROVIDER_ORDER);

function cleanEnv(env: Record<string, string | undefined>, key: string): string {
  return (env[key] ?? "").trim();
}

function dedupeModels(models: Array<string | undefined>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const m of models) {
    const clean = (m ?? "").trim();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
  }
  return out;
}

/** Qwen 3.8 on Groq loops infinitely when given `tools` — NEVER pass tools to any qwen* model. */
export function isQwenModel(model: string): boolean {
  return /qwen/i.test(model.trim());
}

function supportsGroqReasoningEffort(model: string): boolean {
  return /(^|\/)(openai\/)?gpt-oss/i.test(model.trim());
}

function isGeminiThinkingModel(model: string): boolean {
  const m = model.trim().toLowerCase();
  return m.includes("flash-preview") || m.includes("thinking") || m.includes("2.5-pro") || m.includes("3-pro");
}

export function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableJson(item)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableJson(obj[k])}`).join(",")}}`;
}

export function resolveProviderOrder(
  env: Record<string, string | undefined> = process.env,
): AiProviderId[] {
  const raw = cleanEnv(env, "AI_PROVIDER_ORDER");
  if (!raw) return [...DEFAULT_PROVIDER_ORDER];
  const parsed: AiProviderId[] = [];
  const seen = new Set<AiProviderId>();
  for (const token of raw.split(",")) {
    const id = token.trim().toLowerCase() as AiProviderId;
    if (VALID_PROVIDERS.has(id) && !seen.has(id)) {
      seen.add(id);
      parsed.push(id);
    }
  }
  return parsed.length > 0 ? parsed : [...DEFAULT_PROVIDER_ORDER];
}

export function getConfiguredAiProviders(
  env: Record<string, string | undefined> = process.env,
): AdminAiProviderInfo[] {
  const customConfigured = Boolean(cleanEnv(env, "AI_BASE_URL") && cleanEnv(env, "AI_MODEL"));
  const opencodeConfigured = Boolean(
    cleanEnv(env, "OPENCODE_API_KEY") || cleanEnv(env, "OPENCODE_ALLOW_PUBLIC") === "1",
  );
  const groqConfigured = Boolean(cleanEnv(env, "GROQ_API_KEY"));
  const geminiConfigured = Boolean(cleanEnv(env, "GEMINI_API_KEY"));
  const openrouterConfigured = Boolean(cleanEnv(env, "OPENROUTER_API_KEY"));

  const catalog: Record<AiProviderId, AdminAiProviderInfo> = {
    custom: {
      id: "custom",
      label: "Custom OpenAI-Compatible",
      configured: customConfigured,
      defaultModel: cleanEnv(env, "AI_MODEL") || "custom-model",
    },
    opencode: {
      id: "opencode",
      label: "OpenCode Zen",
      configured: opencodeConfigured,
      defaultModel: cleanEnv(env, "OPENCODE_MODEL") || "big-pickle",
      freeSignupUrl: "https://opencode.ai/auth",
    },
    gemini: {
      id: "gemini",
      label: "Google Gemini (1M Context)",
      configured: geminiConfigured,
      defaultModel: cleanEnv(env, "GEMINI_MODEL") || GEMINI_DEFAULT_MODELS[0],
      freeSignupUrl: "https://aistudio.google.com/apikey",
    },
    groq: {
      id: "groq",
      label: "Groq Fast Inference",
      configured: groqConfigured,
      defaultModel: cleanEnv(env, "GROQ_MODEL") || GROQ_SYNTHESIS_MODELS[0],
      freeSignupUrl: "https://console.groq.com/keys",
    },
    openrouter: {
      id: "openrouter",
      label: "OpenRouter Free",
      configured: openrouterConfigured,
      defaultModel: cleanEnv(env, "OPENROUTER_MODEL") || "openrouter/free",
      freeSignupUrl: "https://openrouter.ai/keys",
    },
  };

  return resolveProviderOrder(env).map((id) => catalog[id]);
}

export function getActiveProviderHint(
  env: Record<string, string | undefined> = process.env,
): string {
  const configured = getConfiguredAiProviders(env).find((p) => p.configured);
  return configured ? configured.id : "local";
}

function buildTimeoutSignal(timeoutMs: number): AbortSignal | undefined {
  if (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function") {
    return AbortSignal.timeout(timeoutMs);
  }
  return undefined;
}

function buildGeminiUrl(model: string, useVertex: boolean): string {
  const encoded = encodeURIComponent(model);
  return useVertex
    ? `https://aiplatform.googleapis.com/v1/publishers/google/models/${encoded}:generateContent`
    : `https://generativelanguage.googleapis.com/v1beta/models/${encoded}:generateContent`;
}

function normalizeCustomUrl(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/+$/, "");
  if (trimmed.endsWith("/chat/completions")) return trimmed;
  return `${trimmed}/chat/completions`;
}

/* ────────────────────── OpenAI / Groq Wire Helpers ────────────────────── */

interface OpenAiRawToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

type OpenAiWireMessage =
  | { role: "system" | "user" | "assistant"; content: string }
  | { role: "assistant"; content: string | null; tool_calls: OpenAiRawToolCall[] }
  | { role: "tool"; tool_call_id: string; name: string; content: string };

function extractOpenAiContent(json: unknown): string {
  if (!json || typeof json !== "object") return "";
  const choices = (json as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return "";
  const first = choices[0] as { message?: { content?: unknown }; text?: unknown };
  const content = first?.message?.content ?? first?.text;
  if (typeof content === "string") return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string") {
          return (part as { text: string }).text;
        }
        return "";
      })
      .join("")
      .trim();
  }
  return "";
}

function extractOpenAiToolCalls(json: unknown): OpenAiRawToolCall[] {
  if (!json || typeof json !== "object") return [];
  const choices = (json as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return [];
  const rawCalls = (choices[0] as { message?: { tool_calls?: unknown } })?.message?.tool_calls;
  if (!Array.isArray(rawCalls)) return [];
  const out: OpenAiRawToolCall[] = [];
  for (let i = 0; i < rawCalls.length; i++) {
    const tc = rawCalls[i] as {
      id?: unknown;
      function?: { name?: unknown; arguments?: unknown };
    };
    const name = typeof tc?.function?.name === "string" ? tc.function.name.trim() : "";
    if (!name) continue;
    const argsStr =
      typeof tc.function?.arguments === "string"
        ? tc.function.arguments
        : tc.function?.arguments && typeof tc.function.arguments === "object"
          ? JSON.stringify(tc.function.arguments)
          : "{}";
    out.push({
      id: typeof tc.id === "string" && tc.id.trim() ? tc.id.trim() : `call_${i}_${name}`,
      type: "function",
      function: { name, arguments: argsStr },
    });
  }
  return out;
}

function safeParseToolArgs(raw: unknown): Record<string, unknown> {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === "string" && raw.trim()) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      /* ignore malformed tool args */
    }
  }
  return {};
}

function toOpenAiTools(tools: AiToolDefinition[]) {
  return tools.map((t) => ({
    type: "function" as const,
    function: {
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    },
  }));
}

async function callOpenAiSingleTurn(params: {
  provider: AiProviderId;
  url: string;
  model: string;
  apiKey?: string;
  extraHeaders?: Record<string, string>;
  messages: OpenAiWireMessage[];
  tools?: AiToolDefinition[];
  maxTokens: number;
  temperature: number;
  reasoningEffort?: "low" | "medium";
  fetchImpl: typeof fetch;
  timeoutMs: number;
}): Promise<{
  ok: boolean;
  text: string;
  toolCalls: OpenAiRawToolCall[];
  status?: number;
  reason?: string;
}> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(params.extraHeaders ?? {}),
  };
  if (params.apiKey) {
    headers.Authorization = `Bearer ${params.apiKey}`;
  }

  // HARD GUARD: NEVER pass `tools` to any Qwen model (infinite tool-call loop bug on Groq).
  const allowTools = Boolean(params.tools && params.tools.length > 0 && !isQwenModel(params.model));
  const effectiveTemp =
    params.provider === "groq" ? Math.max(0.2, params.temperature) : params.temperature;
  const effectiveMaxTokens =
    params.provider === "groq" ? Math.min(1_500, params.maxTokens) : params.maxTokens;

  const body: Record<string, unknown> = {
    model: params.model,
    temperature: effectiveTemp,
    max_tokens: effectiveMaxTokens,
    messages: params.messages,
  };
  if (params.provider === "groq" && supportsGroqReasoningEffort(params.model)) {
    body.reasoning_effort = params.reasoningEffort ?? "low";
  }
  if (allowTools && params.tools) {
    body.tools = toOpenAiTools(params.tools);
    body.tool_choice = "auto";
  }

  try {
    const res = await params.fetchImpl(params.url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: buildTimeoutSignal(params.timeoutMs),
    });

    if (!res.ok) {
      return { ok: false, text: "", toolCalls: [], status: res.status, reason: `http_${res.status}` };
    }

    const json = (await res.json()) as unknown;
    const toolCalls = allowTools ? extractOpenAiToolCalls(json) : [];
    const text = extractOpenAiContent(json);
    if (!text && toolCalls.length === 0) {
      return { ok: false, text: "", toolCalls: [], status: res.status, reason: "empty_response" };
    }
    return { ok: true, text, toolCalls, status: res.status };
  } catch (err) {
    const isAbort = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
    return {
      ok: false,
      text: "",
      toolCalls: [],
      reason: isAbort ? "timeout" : "network_error",
    };
  }
}

async function runOpenAiWithToolLoop(params: {
  provider: AiProviderId;
  url: string;
  model: string;
  apiKey?: string;
  extraHeaders?: Record<string, string>;
  systemPrompt: string;
  messages: AiGatewayMessage[];
  tools?: AiToolDefinition[];
  executeTool?: (name: string, args: Record<string, unknown>) => Promise<unknown>;
  maxToolRounds: number;
  maxTokens: number;
  temperature: number;
  reasoningEffort?: "low" | "medium";
  fetchImpl: typeof fetch;
  timeoutMs: number;
}): Promise<{
  ok: boolean;
  text: string;
  status?: number;
  reason?: string;
  toolCallsExecuted: AiToolCallRecord[];
}> {
  const wireMessages: OpenAiWireMessage[] = [
    { role: "system", content: params.systemPrompt },
    ...params.messages.map((m) => ({ role: m.role, content: m.content })),
  ];
  const toolCallsExecuted: AiToolCallRecord[] = [];
  const seenCalls = new Set<string>();
  const canUseTools = Boolean(
    params.tools &&
      params.tools.length > 0 &&
      params.executeTool &&
      params.maxToolRounds > 0 &&
      !isQwenModel(params.model),
  );

  for (let round = 0; round <= (canUseTools ? params.maxToolRounds : 0); round++) {
    const isFinalSynthesisRound = !canUseTools || round >= params.maxToolRounds;
    const turn = await callOpenAiSingleTurn({
      provider: params.provider,
      url: params.url,
      model: params.model,
      apiKey: params.apiKey,
      extraHeaders: params.extraHeaders,
      messages: wireMessages,
      tools: isFinalSynthesisRound ? undefined : params.tools,
      maxTokens: params.maxTokens,
      temperature: params.temperature,
      reasoningEffort: params.reasoningEffort,
      fetchImpl: params.fetchImpl,
      timeoutMs: params.timeoutMs,
    });

    if (!turn.ok) {
      return { ok: false, text: "", status: turn.status, reason: turn.reason, toolCallsExecuted };
    }

    if (turn.toolCalls.length === 0 || isFinalSynthesisRound || !params.executeTool) {
      if (turn.text) {
        return { ok: true, text: turn.text, status: turn.status, toolCallsExecuted };
      }
      return { ok: false, text: "", status: turn.status, reason: "empty_response", toolCallsExecuted };
    }

    // Check duplicate guard across requested tool calls
    const parsedBatch = turn.toolCalls.slice(0, 6).map((tc) => {
      const args = safeParseToolArgs(tc.function.arguments);
      const sig = `${tc.function.name}:${stableJson(args)}`;
      return { tc, args, sig, duplicate: seenCalls.has(sig) };
    });

    const allDuplicates = parsedBatch.every((b) => b.duplicate);
    if (allDuplicates) {
      // Break infinite loop immediately: force a final synthesis turn without tools
      wireMessages.push({
        role: "user",
        content:
          "You already have the exact tool results above. Do not call any more tools; provide your complete, structured final answer now.",
      });
      const finalTurn = await callOpenAiSingleTurn({
        provider: params.provider,
        url: params.url,
        model: params.model,
        apiKey: params.apiKey,
        extraHeaders: params.extraHeaders,
        messages: wireMessages,
        tools: undefined,
        maxTokens: params.maxTokens,
        temperature: params.temperature,
        fetchImpl: params.fetchImpl,
        timeoutMs: params.timeoutMs,
      });
      return {
        ok: finalTurn.ok && Boolean(finalTurn.text),
        text: finalTurn.text,
        status: finalTurn.status,
        reason: finalTurn.ok ? undefined : finalTurn.reason,
        toolCallsExecuted,
      };
    }

    wireMessages.push({
      role: "assistant",
      content: turn.text || null,
      tool_calls: parsedBatch.map((b) => b.tc),
    });

    for (const item of parsedBatch) {
      let resultPayload: unknown;
      if (item.duplicate) {
        resultPayload = {
          duplicateSkipped: true,
          note: "Identical tool call already returned above. Use previous data.",
        };
      } else {
        seenCalls.add(item.sig);
        toolCallsExecuted.push({ name: item.tc.function.name, args: item.args });
        try {
          resultPayload = await params.executeTool(item.tc.function.name, item.args);
        } catch (err) {
          resultPayload = {
            error: err instanceof Error ? err.message : "Tool execution failed",
          };
        }
      }
      wireMessages.push({
        role: "tool",
        tool_call_id: item.tc.id,
        name: item.tc.function.name,
        content: JSON.stringify(resultPayload).slice(0, 12_000),
      });
    }
  }

  return { ok: false, text: "", reason: "tool_loop_exhausted", toolCallsExecuted };
}

/* ────────────────────── Gemini Native Wire Helpers ────────────────────── */

interface GeminiPart {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  functionCall?: { name: string; args?: Record<string, unknown> };
  functionResponse?: { name: string; response: Record<string, unknown> };
  [key: string]: unknown;
}

interface GeminiContentTurn {
  role: "user" | "model";
  parts: GeminiPart[];
}

function toGeminiSchemaType(t: "object" | "string" | "number" | "boolean" | "array"): string {
  return t.toUpperCase();
}

function toGeminiFunctionDeclarations(tools: AiToolDefinition[]) {
  return tools.map((t) => {
    const props: Record<string, unknown> = {};
    for (const [k, prop] of Object.entries(t.parameters.properties)) {
      props[k] = {
        type: toGeminiSchemaType(prop.type),
        description: prop.description,
        ...(prop.enum ? { enum: prop.enum } : {}),
        ...(prop.items ? { items: { type: toGeminiSchemaType(prop.items.type) } } : {}),
      };
    }
    return {
      name: t.name,
      description: t.description,
      parameters: {
        type: "OBJECT",
        properties: props,
        ...(t.parameters.required && t.parameters.required.length > 0
          ? { required: t.parameters.required }
          : {}),
      },
    };
  });
}

function extractGeminiParts(json: unknown): {
  text: string;
  functionCalls: Array<{ name: string; args: Record<string, unknown> }>;
  rawParts: GeminiPart[];
} {
  if (!json || typeof json !== "object") return { text: "", functionCalls: [], rawParts: [] };
  const candidates = (json as { candidates?: unknown }).candidates;
  if (!Array.isArray(candidates) || candidates.length === 0) {
    return { text: "", functionCalls: [], rawParts: [] };
  }
  const parts = (candidates[0] as { content?: { parts?: unknown } })?.content?.parts;
  if (!Array.isArray(parts)) return { text: "", functionCalls: [], rawParts: [] };

  const textChunks: string[] = [];
  const functionCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const rawParts: GeminiPart[] = [];

  for (const p of parts) {
    if (!p || typeof p !== "object") continue;
    const partObj = p as GeminiPart;
    // Preserve raw part objects verbatim (including Gemini 3.x `thoughtSignature`!) so round-2 echo never HTTP 400s
    rawParts.push(partObj);
    if (partObj.thought === true) continue;
    if (typeof partObj.text === "string") {
      textChunks.push(partObj.text);
    } else if (partObj.functionCall && typeof partObj.functionCall.name === "string") {
      const args = safeParseToolArgs(partObj.functionCall.args);
      functionCalls.push({ name: partObj.functionCall.name, args });
    }
  }

  return { text: textChunks.join("").trim(), functionCalls, rawParts };
}

async function callGeminiSingleTurn(params: {
  apiKey: string;
  model: string;
  useVertex: boolean;
  systemPrompt: string;
  contents: GeminiContentTurn[];
  tools?: AiToolDefinition[];
  maxTokens: number;
  temperature: number;
  fetchImpl: typeof fetch;
  timeoutMs: number;
}): Promise<{
  ok: boolean;
  text: string;
  functionCalls: Array<{ name: string; args: Record<string, unknown> }>;
  rawParts: GeminiPart[];
  status?: number;
  reason?: string;
}> {
  const url = buildGeminiUrl(params.model, params.useVertex);
  const thinkingModel = isGeminiThinkingModel(params.model);
  const generationConfig: Record<string, unknown> = {
    temperature: params.temperature,
    maxOutputTokens: thinkingModel ? Math.max(2_048, params.maxTokens) : params.maxTokens,
  };
  if (thinkingModel) {
    generationConfig.thinkingConfig = { thinkingBudget: 0 };
  }

  const body: Record<string, unknown> = {
    systemInstruction: { parts: [{ text: params.systemPrompt }] },
    contents: params.contents,
    generationConfig,
  };
  if (params.tools && params.tools.length > 0) {
    body.tools = [{ functionDeclarations: toGeminiFunctionDeclarations(params.tools) }];
  }

  try {
    const res = await params.fetchImpl(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": params.apiKey,
      },
      body: JSON.stringify(body),
      signal: buildTimeoutSignal(params.timeoutMs),
    });

    if (!res.ok) {
      return {
        ok: false,
        text: "",
        functionCalls: [],
        rawParts: [],
        status: res.status,
        reason: `http_${res.status}`,
      };
    }

    const json = (await res.json()) as unknown;
    const extracted = extractGeminiParts(json);
    if (!extracted.text && extracted.functionCalls.length === 0) {
      return {
        ok: false,
        text: "",
        functionCalls: [],
        rawParts: [],
        status: res.status,
        reason: "empty_response",
      };
    }
    return {
      ok: true,
      text: extracted.text,
      functionCalls: extracted.functionCalls,
      rawParts: extracted.rawParts,
      status: res.status,
    };
  } catch (err) {
    const isAbort = err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
    return {
      ok: false,
      text: "",
      functionCalls: [],
      rawParts: [],
      reason: isAbort ? "timeout" : "network_error",
    };
  }
}

async function runGeminiWithToolLoop(params: {
  apiKey: string;
  model: string;
  useVertex: boolean;
  systemPrompt: string;
  messages: AiGatewayMessage[];
  tools?: AiToolDefinition[];
  executeTool?: (name: string, args: Record<string, unknown>) => Promise<unknown>;
  maxToolRounds: number;
  maxTokens: number;
  temperature: number;
  fetchImpl: typeof fetch;
  timeoutMs: number;
}): Promise<{
  ok: boolean;
  text: string;
  status?: number;
  reason?: string;
  toolCallsExecuted: AiToolCallRecord[];
}> {
  const contents: GeminiContentTurn[] = params.messages.map((m) => ({
    role: m.role === "assistant" ? "model" : "user",
    parts: [{ text: m.content }],
  }));
  const toolCallsExecuted: AiToolCallRecord[] = [];
  const seenCalls = new Set<string>();
  const canUseTools = Boolean(
    params.tools && params.tools.length > 0 && params.executeTool && params.maxToolRounds > 0,
  );

  for (let round = 0; round <= (canUseTools ? params.maxToolRounds : 0); round++) {
    const isFinalSynthesisRound = !canUseTools || round >= params.maxToolRounds;
    const turn = await callGeminiSingleTurn({
      apiKey: params.apiKey,
      model: params.model,
      useVertex: params.useVertex,
      systemPrompt: params.systemPrompt,
      contents,
      tools: isFinalSynthesisRound ? undefined : params.tools,
      maxTokens: params.maxTokens,
      temperature: params.temperature,
      fetchImpl: params.fetchImpl,
      timeoutMs: params.timeoutMs,
    });

    if (!turn.ok) {
      return { ok: false, text: "", status: turn.status, reason: turn.reason, toolCallsExecuted };
    }

    if (turn.functionCalls.length === 0 || isFinalSynthesisRound || !params.executeTool) {
      if (turn.text) {
        return { ok: true, text: turn.text, status: turn.status, toolCallsExecuted };
      }
      return { ok: false, text: "", status: turn.status, reason: "empty_response", toolCallsExecuted };
    }

    const parsedBatch = turn.functionCalls.slice(0, 6).map((fc) => {
      const sig = `${fc.name}:${stableJson(fc.args)}`;
      return { fc, sig, duplicate: seenCalls.has(sig) };
    });

    const allDuplicates = parsedBatch.every((b) => b.duplicate);
    if (allDuplicates) {
      const reminderText =
        "You already received the exact tool results above. Do not call any more tools; provide your complete, structured final answer now.";
      const lastTurn = contents[contents.length - 1];
      if (lastTurn && lastTurn.role === "user") {
        lastTurn.parts.push({ text: reminderText });
      } else {
        contents.push({
          role: "user",
          parts: [{ text: reminderText }],
        });
      }
      const finalTurn = await callGeminiSingleTurn({
        apiKey: params.apiKey,
        model: params.model,
        useVertex: params.useVertex,
        systemPrompt: params.systemPrompt,
        contents,
        tools: undefined,
        maxTokens: params.maxTokens,
        temperature: params.temperature,
        fetchImpl: params.fetchImpl,
        timeoutMs: params.timeoutMs,
      });
      return {
        ok: finalTurn.ok && Boolean(finalTurn.text),
        text: finalTurn.text,
        status: finalTurn.status,
        reason: finalTurn.ok ? undefined : finalTurn.reason,
        toolCallsExecuted,
      };
    }

    let echoedFcCount = 0;
    const modelPartsToEcho = turn.rawParts.filter((part) => {
      if (part.functionCall) {
        echoedFcCount += 1;
        return echoedFcCount <= 6;
      }
      return true;
    });
    contents.push({
      role: "model",
      parts: modelPartsToEcho.length > 0 ? modelPartsToEcho : parsedBatch.map((b) => ({ functionCall: b.fc })),
    });

    const responseParts: GeminiPart[] = [];
    for (const item of parsedBatch) {
      let resultPayload: unknown;
      if (item.duplicate) {
        resultPayload = {
          duplicateSkipped: true,
          note: "Identical tool call already returned above. Use previous data.",
        };
      } else {
        seenCalls.add(item.sig);
        toolCallsExecuted.push({ name: item.fc.name, args: item.fc.args });
        try {
          resultPayload = await params.executeTool(item.fc.name, item.fc.args);
        } catch (err) {
          resultPayload = {
            error: err instanceof Error ? err.message : "Tool execution failed",
          };
        }
      }
      const wrappedResponse =
        resultPayload && typeof resultPayload === "object" && !Array.isArray(resultPayload)
          ? (resultPayload as Record<string, unknown>)
          : { result: resultPayload };
      responseParts.push({
        functionResponse: {
          name: item.fc.name,
          response: wrappedResponse,
        },
      });
    }

    contents.push({ role: "user", parts: responseParts });
  }

  return { ok: false, text: "", reason: "tool_loop_exhausted", toolCallsExecuted };
}

/* ────────────────────── Public Gateway Entrypoints ────────────────────── */

/**
 * Calls configured free AI providers with native Function Calling / Tool Use (up to `maxToolRounds=3`),
 * hard duplicate-call guard, automatic Gemini `generativelanguage` (default) + Vertex `AQ.` fallback,
 * Groq `reasoning_effort: "low"` + strict no-tools guard on `qwen*`, and graceful provider failover.
 */
export async function callAiGatewayWithTools(
  input: AiToolGatewayInput,
  deps: AiGatewayDeps = {},
): Promise<AiToolGatewayResult> {
  const env = deps.env ?? process.env;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const timeoutMs = deps.timeoutMs ?? 18_000;
  const maxTokens = Math.min(4_096, Math.max(256, input.maxTokens ?? 2_048));
  const temperature =
    typeof input.temperature === "number" && input.temperature > 0 && input.temperature <= 1.2
      ? input.temperature
      : 0.25;
  const maxToolRounds = Math.min(5, Math.max(0, input.maxToolRounds ?? 4));
  const reasoningTier = input.reasoningTier === "deep" ? "deep" : "standard";
  const groqReasoningEffort: "low" | "medium" = reasoningTier === "deep" ? "medium" : "low";
  const hasTools = Boolean(input.tools && input.tools.length > 0 && input.executeTool && maxToolRounds > 0);

  const order = resolveProviderOrder(env);
  const attempts: AiAttemptLog[] = [];

  for (const provider of order) {
    if (provider === "custom") {
      const baseUrl = cleanEnv(env, "AI_BASE_URL");
      const model = cleanEnv(env, "AI_MODEL");
      if (!baseUrl || !model) continue;
      const apiKey = cleanEnv(env, "AI_API_KEY") || undefined;
      const r = await runOpenAiWithToolLoop({
        provider,
        url: normalizeCustomUrl(baseUrl),
        model,
        apiKey,
        systemPrompt: input.systemPrompt,
        messages: input.messages,
        tools: hasTools ? input.tools : undefined,
        executeTool: input.executeTool,
        maxToolRounds,
        maxTokens,
        temperature,
        fetchImpl,
        timeoutMs,
      });
      attempts.push({ provider, model, ok: r.ok, status: r.status, reason: r.reason });
      if (r.ok) return { ok: true, provider, model, text: r.text, attempts, toolCallsExecuted: r.toolCallsExecuted };
      continue;
    }

    if (provider === "opencode") {
      const key = cleanEnv(env, "OPENCODE_API_KEY");
      const allowPublic = cleanEnv(env, "OPENCODE_ALLOW_PUBLIC") === "1";
      if (!key && !allowPublic) continue;
      const models = dedupeModels([
        cleanEnv(env, "OPENCODE_MODEL"),
        "big-pickle",
        "deepseek-v4.1-flash-free",
      ]);
      for (const model of models) {
        const r = await runOpenAiWithToolLoop({
          provider,
          url: "https://opencode.ai/zen/v1/chat/completions",
          model,
          apiKey: key || "public",
          systemPrompt: input.systemPrompt,
          messages: input.messages,
          tools: hasTools ? input.tools : undefined,
          executeTool: input.executeTool,
          maxToolRounds,
          maxTokens,
          temperature,
          fetchImpl,
          timeoutMs,
        });
        attempts.push({ provider, model, ok: r.ok, status: r.status, reason: r.reason });
        if (r.ok) return { ok: true, provider, model, text: r.text, attempts, toolCallsExecuted: r.toolCallsExecuted };
        if (r.status === 401 || r.status === 403) break;
      }
      continue;
    }

    if (provider === "gemini") {
      const key = cleanEnv(env, "GEMINI_API_KEY");
      if (!key) continue;
      const preferVertex = cleanEnv(env, "GEMINI_USE_VERTEX") === "1";
      const isAqKey = key.startsWith("AQ.");
      const geminiList = reasoningTier === "deep" ? GEMINI_DEEP_MODELS : GEMINI_DEFAULT_MODELS;
      const models = dedupeModels([cleanEnv(env, "GEMINI_MODEL"), ...geminiList]);

      // Default ALL keys (AIza... and AQ....) to generativelanguage.googleapis.com/v1beta.
      // Only use aiplatform.googleapis.com when GEMINI_USE_VERTEX=1 OR as fallback on 401/403 for AQ. keys.
      const endpointPlan: boolean[] = preferVertex
        ? [true]
        : isAqKey
          ? [false, true]
          : [false];

      for (const useVertex of endpointPlan) {
        let authFailedOnThisEndpoint = false;
        for (const model of models) {
          const r = await runGeminiWithToolLoop({
            apiKey: key,
            model,
            useVertex,
            systemPrompt: input.systemPrompt,
            messages: input.messages,
            tools: hasTools ? input.tools : undefined,
            executeTool: input.executeTool,
            maxToolRounds,
            maxTokens,
            temperature,
            fetchImpl,
            timeoutMs,
          });
          attempts.push({ provider, model, ok: r.ok, status: r.status, reason: r.reason });
          if (r.ok) {
            return {
              ok: true,
              provider,
              model,
              text: r.text,
              attempts,
              toolCallsExecuted: r.toolCallsExecuted,
            };
          }
          if (r.status === 401 || r.status === 403) {
            authFailedOnThisEndpoint = true;
            break;
          }
        }
        // Only fall through to Vertex fallback if generativelanguage failed with 401/403 on an AQ. key
        if (!authFailedOnThisEndpoint) break;
      }
      continue;
    }

    if (provider === "groq") {
      const key = cleanEnv(env, "GROQ_API_KEY");
      if (!key) continue;

      const models = hasTools
        ? dedupeModels([cleanEnv(env, "GROQ_MODEL"), ...GROQ_TOOL_MODELS]).filter(
            (m) => !isQwenModel(m),
          )
        : dedupeModels([cleanEnv(env, "GROQ_MODEL"), ...GROQ_SYNTHESIS_MODELS]);

      for (const model of models) {
        const r = await runOpenAiWithToolLoop({
          provider,
          url: "https://api.groq.com/openai/v1/chat/completions",
          model,
          apiKey: key,
          systemPrompt: input.systemPrompt,
          messages: input.messages,
          tools: hasTools ? input.tools : undefined,
          executeTool: input.executeTool,
          maxToolRounds,
          maxTokens,
          temperature: Math.max(0.2, temperature),
          reasoningEffort: groqReasoningEffort,
          fetchImpl,
          timeoutMs,
        });
        attempts.push({ provider, model, ok: r.ok, status: r.status, reason: r.reason });
        if (r.ok) return { ok: true, provider, model, text: r.text, attempts, toolCallsExecuted: r.toolCallsExecuted };
        if (r.status === 401 || r.status === 403) break;
      }

      // If all tool-capable Groq models failed (e.g. 429 on gpt-oss), try non-tool synthesis fallback (incl. qwen/qwen3.8-27b WITHOUT tools!)
      if (hasTools) {
        const lastAttempt = attempts[attempts.length - 1];
        const groqAuthDead = lastAttempt?.provider === "groq" && (lastAttempt.status === 401 || lastAttempt.status === 403);
        if (!groqAuthDead) {
          const fallbackModel = "qwen/qwen3.8-27b";
          const r = await runOpenAiWithToolLoop({
            provider,
            url: "https://api.groq.com/openai/v1/chat/completions",
            model: fallbackModel,
            apiKey: key,
            systemPrompt: input.systemPrompt,
            messages: input.messages,
            tools: undefined,
            executeTool: undefined,
            maxToolRounds: 0,
            maxTokens,
            temperature: Math.max(0.2, temperature),
            fetchImpl,
            timeoutMs,
          });
          attempts.push({ provider, model: fallbackModel, ok: r.ok, status: r.status, reason: r.reason });
          if (r.ok) return { ok: true, provider, model: fallbackModel, text: r.text, attempts, toolCallsExecuted: [] };
        }
      }
      continue;
    }

    if (provider === "openrouter") {
      const key = cleanEnv(env, "OPENROUTER_API_KEY");
      if (!key) continue;
      const referer = cleanEnv(env, "NEXT_PUBLIC_SITE_URL") || "https://mft-admin.vercel.app";
      const models = dedupeModels([cleanEnv(env, "OPENROUTER_MODEL"), "openrouter/free"]);
      for (const model of models) {
        const r = await runOpenAiWithToolLoop({
          provider,
          url: "https://openrouter.ai/api/v1/chat/completions",
          model,
          apiKey: key,
          extraHeaders: {
            "HTTP-Referer": referer,
            "X-Title": "MFT Studio AI",
          },
          systemPrompt: input.systemPrompt,
          messages: input.messages,
          tools: hasTools ? input.tools : undefined,
          executeTool: input.executeTool,
          maxToolRounds,
          maxTokens,
          temperature,
          fetchImpl,
          timeoutMs,
        });
        attempts.push({ provider, model, ok: r.ok, status: r.status, reason: r.reason });
        if (r.ok) return { ok: true, provider, model, text: r.text, attempts, toolCallsExecuted: r.toolCallsExecuted };
        if (r.status === 401 || r.status === 403) break;
      }
    }
  }

  return {
    ok: false,
    provider: "local",
    model: "mft-local-studio",
    text: "",
    attempts,
    toolCallsExecuted: [],
  };
}

/**
 * Backwards-compatible single-turn gateway entrypoint (no tool loop).
 */
export async function callAiGateway(
  input: AiGatewayInput,
  deps: AiGatewayDeps = {},
): Promise<AiGatewayResult> {
  const res = await callAiGatewayWithTools(
    {
      ...input,
      tools: undefined,
      executeTool: undefined,
      maxToolRounds: 0,
    },
    deps,
  );
  return {
    ok: res.ok,
    provider: res.provider,
    model: res.model,
    text: res.text,
    attempts: res.attempts,
  };
}

/**
 * Extracts and strips an optional fenced ```` ```mft-actions ... ``` ```` JSON block
 * from an LLM response. Never throws on malformed JSON.
 */
export function extractMftActionsBlock(rawText: string): {
  cleanReply: string;
  parsed: { actions?: unknown; draft?: unknown; drafts?: unknown } | null;
} {
  if (!rawText) return { cleanReply: "", parsed: null };
  const mftRegex = /```mft-actions\s*([\s\S]*?)```/i;
  const mftMatch = rawText.match(mftRegex);
  if (mftMatch) {
    const cleanReply = rawText.replace(mftRegex, "").trim();
    const jsonCandidate = (mftMatch[1] ?? "").trim();
    if (!jsonCandidate) {
      return { cleanReply, parsed: null };
    }
    try {
      const parsed = JSON.parse(jsonCandidate) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return {
          cleanReply,
          parsed: parsed as { actions?: unknown; draft?: unknown; drafts?: unknown },
        };
      }
    } catch {
      // Ignore malformed LLM JSON cleanly
    }
    return { cleanReply, parsed: null };
  }

  // Fallback: some external LLMs label the trailing action block ```json instead of ```mft-actions
  const jsonFenceRegex = /```json\s*([\s\S]*?)```\s*$/i;
  const jsonMatch = rawText.match(jsonFenceRegex);
  if (jsonMatch) {
    const jsonCandidate = (jsonMatch[1] ?? "").trim();
    if (jsonCandidate) {
      try {
        const parsed = JSON.parse(jsonCandidate) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const rec = parsed as Record<string, unknown>;
          if ("draft" in rec || "drafts" in rec || "actions" in rec) {
            return {
              cleanReply: rawText.replace(jsonFenceRegex, "").trim(),
              parsed: rec as { actions?: unknown; draft?: unknown; drafts?: unknown },
            };
          }
        }
      } catch {
        // Not an mft-actions JSON block — leave reply untouched
      }
    }
  }

  return { cleanReply: rawText.trim(), parsed: null };
}
