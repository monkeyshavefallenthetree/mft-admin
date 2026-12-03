/**
 * Deterministic, isolated per-chat memory engine for MFT Admin AI.
 *
 * Design guarantees:
 * - Zero extra LLM roundtrips or API cost: extracts structured facts, pinned notes,
 *   active topics, active date ranges, and a rolling summary purely in TypeScript.
 * - Strictly scoped per chat session ID — starting "+ New Chat" starts with fresh empty memory.
 * - Safely bounded in size so injecting `CHAT SESSION MEMORY` into `buildAdminSystemPrompt`
 *   never blows up Groq / Gemini token budgets even on 50-turn conversations.
 */

import { parseDateRangeFromText } from "@/lib/admin/bilingualMatch";

export interface ChatMemoryDateRange {
  fromDate: string;
  toDate: string;
  label?: string;
}

export interface ChatSessionMemory {
  summary: string;
  facts: string[];
  pinnedNotes?: string[];
  activeTopics: string[];
  activeDateRange?: ChatMemoryDateRange | null;
  updatedAt: number;
}

export interface MinimalChatMemoryMessage {
  role: "user" | "assistant";
  content: string;
  createdAt?: number;
}

const MAX_SUMMARY_CHARS = 480;
const MAX_FACTS = 12;
const MAX_FACT_CHARS = 180;
const MAX_PINNED_NOTES = 8;
const MAX_NOTE_CHARS = 180;
const MAX_TOPICS = 8;
const MAX_TOPIC_CHARS = 48;

const YMD_RE = /^\d{4}-\d{2}-\d{2}$/;

const EXPLICIT_MEMORY_CUE_RE =
  /(?:\b(?:remember(?:\s+that)?|keep\s+in\s+mind|note\s+that|from\s+now\s+on|always|never|prefer|focus\s+on|for\s+this\s+chat)\b|(?:افتكر|خلي\s*بالك|خلّي\s*بالك|دايما|دايماً|دائما|دائماً|ملاحظة|ملحوظة|احفظ|ركز\s+على|ركّز\s+على|المهم|من\s+دلوقتي|ماتنساش|ما\s*تنساش))/i;

const TOPIC_RULES: Array<{ label: string; pattern: RegExp }> = [
  { label: "HR & Attendance", pattern: /\b(?:hr|attendance|clock[\s-]*in|late|absent|shift|hours)\b|حضور|انصراف|تأخير|شيفت/i },
  { label: "Payroll", pattern: /\b(?:payroll|salary|salaries|deduction)\b|مرتب|مرتبات|رواتب|خصومات/i },
  { label: "Exceptions & Leave", pattern: /\b(?:exception|overtime|leave|vacation|permission|reimbursement|expense)\b|استثناء|اوفرتايم|أوفرتايم|اجازة|إجازة|مصاريف/i },
  { label: "Tasks & Delivery", pattern: /\b(?:tasks?|overdue|edits?|sherif|approval|kanban)\b|مهام|تاسك|تاسكات|تعديلات/i },
  { label: "Projects", pattern: /\bprojects?\b|مشروع|مشاريع/i },
  { label: "Client Vault", pattern: /\b(?:vault|canva|figma|drive|strategy|calendar|mood\s*board)\b|فولت|كانفا|درايف|فيجما/i },
  { label: "Account Managers", pattern: /\b(?:account\s*manager|workload|doaa|gloria)\b|اكونت\s*مانجر|دعاء|جلوريا/i },
  { label: "Reports", pattern: /\b(?:report|csv|pdf|export)\b|تقرير|ريبورت|شيت/i },
];

function cleanLine(text: string, maxLen: number): string {
  const single = text.replace(/\s+/g, " ").trim();
  if (!single) return "";
  return single.length > maxLen ? `${single.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…` : single;
}

function dedupeStrings(items: string[], maxItems: number, maxLen: number): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of items) {
    const cleaned = cleanLine(raw, maxLen);
    if (!cleaned || cleaned.length < 2) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length >= maxItems) break;
  }
  return out;
}

function sanitizeDateRange(raw: unknown): ChatMemoryDateRange | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const fromDate = typeof rec.fromDate === "string" ? rec.fromDate.trim().slice(0, 10) : "";
  const toDate = typeof rec.toDate === "string" ? rec.toDate.trim().slice(0, 10) : "";
  if (!YMD_RE.test(fromDate) || !YMD_RE.test(toDate)) return null;
  const [a, b] = fromDate <= toDate ? [fromDate, toDate] : [toDate, fromDate];
  const label = typeof rec.label === "string" ? cleanLine(rec.label, 80) : undefined;
  return {
    fromDate: a,
    toDate: b,
    ...(label ? { label } : {}),
  };
}

export function sanitizeChatSessionMemory(raw: unknown): ChatSessionMemory | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const summary = typeof rec.summary === "string" ? cleanLine(rec.summary, MAX_SUMMARY_CHARS) : "";
  const facts = Array.isArray(rec.facts)
    ? dedupeStrings(
        rec.facts.filter((x): x is string => typeof x === "string"),
        MAX_FACTS,
        MAX_FACT_CHARS,
      )
    : [];
  const pinnedNotes = Array.isArray(rec.pinnedNotes)
    ? dedupeStrings(
        rec.pinnedNotes.filter((x): x is string => typeof x === "string"),
        MAX_PINNED_NOTES,
        MAX_NOTE_CHARS,
      )
    : [];
  const activeTopics = Array.isArray(rec.activeTopics)
    ? dedupeStrings(
        rec.activeTopics.filter((x): x is string => typeof x === "string"),
        MAX_TOPICS,
        MAX_TOPIC_CHARS,
      )
    : [];
  const activeDateRange = sanitizeDateRange(rec.activeDateRange);
  const updatedAt =
    typeof rec.updatedAt === "number" && Number.isFinite(rec.updatedAt) && rec.updatedAt > 0
      ? rec.updatedAt
      : Date.now();

  if (
    !summary &&
    facts.length === 0 &&
    pinnedNotes.length === 0 &&
    activeTopics.length === 0 &&
    !activeDateRange
  ) {
    return undefined;
  }

  return {
    summary,
    facts,
    ...(pinnedNotes.length > 0 ? { pinnedNotes } : {}),
    activeTopics,
    ...(activeDateRange ? { activeDateRange } : {}),
    updatedAt,
  };
}

export function extractChatSessionMemory(
  messages: MinimalChatMemoryMessage[],
  existing?: ChatSessionMemory | null,
  todayCairoYmd = new Date().toISOString().slice(0, 10),
): ChatSessionMemory {
  const existingPinned = dedupeStrings(existing?.pinnedNotes ?? [], MAX_PINNED_NOTES, MAX_NOTE_CHARS);
  const existingFacts = dedupeStrings(existing?.facts ?? [], MAX_FACTS, MAX_FACT_CHARS);

  const userMessages = messages.filter(
    (m) => m.role === "user" && typeof m.content === "string" && m.content.trim().length > 0,
  );

  // 1. Collect explicit "remember/note/preference" statements across ALL turns in this chat
  const explicitFacts: string[] = [];
  for (const m of userMessages) {
    const text = m.content.trim();
    if (EXPLICIT_MEMORY_CUE_RE.test(text)) {
      explicitFacts.push(cleanLine(text, MAX_FACT_CHARS));
    }
  }

  // 2. Capture earlier turn goals that would fall off the 6-turn recent window
  const olderCut = Math.max(0, userMessages.length - 6);
  const earlierGoals: string[] = [];
  for (let i = 0; i < olderCut; i += 1) {
    const snippet = cleanLine(userMessages[i]!.content, 130);
    if (snippet.length >= 6) {
      earlierGoals.push(snippet);
    }
  }

  // 3. Also distill recent key user asks (when conversation is compact, keep top highlights)
  const recentHighlights: string[] = [];
  for (const m of userMessages.slice(-4)) {
    const snippet = cleanLine(m.content, 120);
    if (snippet.length >= 8) {
      recentHighlights.push(snippet);
    }
  }

  const facts = dedupeStrings(
    [...explicitFacts, ...existingFacts, ...earlierGoals, ...recentHighlights],
    MAX_FACTS,
    MAX_FACT_CHARS,
  );

  // 4. Track latest active date range mentioned in THIS chat
  let activeDateRange: ChatMemoryDateRange | null = existing?.activeDateRange ?? null;
  for (let i = userMessages.length - 1; i >= 0; i -= 1) {
    const found = parseDateRangeFromText(userMessages[i]!.content, todayCairoYmd);
    if (found) {
      activeDateRange = {
        fromDate: found.fromDate,
        toDate: found.toDate,
        label: found.label,
      };
      break;
    }
  }

  // 5. Active topic tags discussed in THIS chat
  const combinedUserText = userMessages.map((m) => m.content).join(" \n ");
  const matchedTopics: string[] = [];
  for (const rule of TOPIC_RULES) {
    if (rule.pattern.test(combinedUserText)) {
      matchedTopics.push(rule.label);
    }
  }
  const activeTopics = dedupeStrings(
    [...matchedTopics, ...(existing?.activeTopics ?? [])],
    MAX_TOPICS,
    MAX_TOPIC_CHARS,
  );

  // 6. Build crisp rolling summary
  const summaryParts: string[] = [];
  if (activeTopics.length > 0) {
    summaryParts.push(`Topics: ${activeTopics.slice(0, 4).join(", ")}`);
  }
  if (activeDateRange) {
    summaryParts.push(`Period: ${activeDateRange.fromDate} → ${activeDateRange.toDate}`);
  }
  if (existingPinned.length > 0) {
    summaryParts.push(`Pinned: ${existingPinned.slice(0, 2).join(" | ")}`);
  }
  const latestFocus = facts[0] || recentHighlights[recentHighlights.length - 1] || "";
  if (latestFocus) {
    summaryParts.push(`Key context: ${latestFocus}`);
  }
  const summary = cleanLine(summaryParts.join(" · "), MAX_SUMMARY_CHARS);

  return {
    summary,
    facts,
    ...(existingPinned.length > 0 ? { pinnedNotes: existingPinned } : {}),
    activeTopics,
    ...(activeDateRange ? { activeDateRange } : {}),
    updatedAt: messages[messages.length - 1]?.createdAt || Date.now(),
  };
}

export function formatChatMemoryForPrompt(memory?: ChatSessionMemory | null): string {
  if (!memory) return "";
  const lines: string[] = [];
  if (memory.summary) {
    lines.push(`- Summary: ${cleanLine(memory.summary, 300)}`);
  }
  if (memory.activeDateRange) {
    lines.push(
      `- Active Date Window: ${memory.activeDateRange.fromDate} → ${memory.activeDateRange.toDate}${
        memory.activeDateRange.label ? ` (${memory.activeDateRange.label})` : ""
      }`,
    );
  }
  if (memory.activeTopics.length > 0) {
    lines.push(`- Topics in this chat: ${memory.activeTopics.join(", ")}`);
  }
  if (memory.pinnedNotes && memory.pinnedNotes.length > 0) {
    lines.push("- Pinned Instructions/Notes for this chat:");
    for (const note of memory.pinnedNotes.slice(0, MAX_PINNED_NOTES)) {
      lines.push(`  • ${note}`);
    }
  }
  if (memory.facts.length > 0) {
    lines.push("- Remembered Context from earlier turns in this chat:");
    for (const fact of memory.facts.slice(0, 8)) {
      lines.push(`  • ${fact}`);
    }
  }
  if (lines.length === 0) return "";
  const block = `CHAT SESSION MEMORY (isolated to this chat only):\n${lines.join("\n")}`;
  return block.length > 1100 ? `${block.slice(0, 1097)}...` : block;
}

export function buildSessionMemorySignature(memory?: ChatSessionMemory | null): string {
  if (!memory) return "none";
  return JSON.stringify({
    s: memory.summary || "",
    f: memory.facts || [],
    p: memory.pinnedNotes || [],
    t: memory.activeTopics || [],
    d: memory.activeDateRange
      ? `${memory.activeDateRange.fromDate}:${memory.activeDateRange.toDate}`
      : "",
  });
}
