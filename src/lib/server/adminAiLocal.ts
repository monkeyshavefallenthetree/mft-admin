/**
 * Smart deterministic local analyzer, HR-POL-2026 advisor, bilingual prompt-to-task parser,
 * action/draft sanitizer, and system prompt builder for MFT Admin Super AI.
 *
 * Guarantees:
 * - Works immediately out-of-the-box with zero API keys (English, Arabic, Franco-Arabic).
 * - Strictly enforces role boundaries (`ops_admin` cannot view HR data/actions/drafts or
 *   other Account Managers' accounts/projects/tasks; `hr_admin` cannot view Ops/Client Portal
 *   data/actions/drafts; `super_admin` has full access).
 * - Sanitizes every action `href` via `isPathAllowedForRole` and every draft `type` via role whitelist.
 * - Extracts single or multi-task `create_task` drafts both locally AND as automatic fallback
 *   when an external LLM answers a task-creation prompt without emitting a valid `mft-actions` block.
 */

import { findNavItem, isPathAllowedForRole, type AdminRole } from "@/lib/admin/nav";
import { addDaysToYmd } from "@/lib/admin/cairoTime";
import { TASK_DEPARTMENTS } from "@/lib/admin/constants";
import type {
  AdminAiAction,
  AdminAiCreateTaskDraft,
  AdminAiDraft,
} from "@/lib/admin/adminAiTypes";
import type {
  AdminAiWorkspaceContext,
  SafeWorkerRosterEntry,
} from "@/lib/server/adminAiContext";

const VALID_DEPARTMENTS = new Set<string>(TASK_DEPARTMENTS);
const VALID_TASK_PRIORITIES = new Set(["low", "medium", "high", "urgent"]);
const VALID_ALERT_PRIORITIES = new Set(["low", "medium", "high"]);
const MAX_BATCH_DRAFTS = 8;

const DRAFT_ROLE_ALLOWLIST: Record<AdminAiDraft["type"], AdminRole[]> = {
  create_task: ["super_admin", "ops_admin"],
  client_reply_draft: ["super_admin", "ops_admin"],
  send_hr_alert: ["super_admin", "hr_admin"],
  hr_notice_draft: ["super_admin", "hr_admin"],
};

export function isArabicText(text: string): boolean {
  return /[\u0600-\u06FF]/.test(text);
}

function normalizeDraftType(raw: unknown): AdminAiDraft["type"] | null {
  if (typeof raw !== "string") return null;
  const clean = raw.trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (
    clean === "create_task" ||
    clean === "task" ||
    clean === "new_task" ||
    clean === "add_task" ||
    clean === "assign_task" ||
    clean === "create_tasks"
  ) {
    return "create_task";
  }
  if (clean === "send_hr_alert" || clean === "hr_alert" || clean === "alert") {
    return "send_hr_alert";
  }
  if (clean === "client_reply_draft" || clean === "client_reply") {
    return "client_reply_draft";
  }
  if (clean === "hr_notice_draft" || clean === "hr_notice") {
    return "hr_notice_draft";
  }
  return null;
}

function normalizeDepartment(raw: unknown, fallbackText = ""): string {
  const clean = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (VALID_DEPARTMENTS.has(clean)) return clean;

  const probe = `${clean} ${fallbackText}`.toLowerCase();
  if (
    /\b(design|ui|ux|graphic|brand|branding|logo|figma|poster|banner|visual|creative)\b/i.test(probe) ||
    /(تصميم|جرافيك|ديزاين|براند|لوجو|بوستر|بانر|فيجما)/.test(probe)
  ) {
    return "design";
  }
  if (
    /\b(dev|develop|development|code|coding|web|website|app|mobile|frontend|backend|api|bug|fix|deploy|landing\s*page|seo\s*tech|engineer)\b/i.test(
      probe,
    ) ||
    /(كود|موقع|برمجة|تطوير|تطبيق|ويب|لاندنج|باك اند|فرونت)/.test(probe)
  ) {
    return "development";
  }
  if (
    /\b(market|marketing|social|media|reel|reels|video|shoot|content|copy|copywriting|ads|campaign|meta|tiktok|instagram|seo|post|posts|story|stories)\b/i.test(
      probe,
    ) ||
    /(سوشيال|تسويق|ميديا|ريلز|ريل|فيديو|محتوى|كوبي|إعلان|اعلان|حملة|بوست|ستوري)/.test(probe)
  ) {
    return "marketing";
  }
  if (/\b(manage|management|account|client\s*call|meeting|strategy|proposal)\b/i.test(probe) || /(إدارة|اجتماع|عميل|خطة|عرض)/.test(probe)) {
    return "management";
  }
  if (/\b(ops|operations|logistics|delivery|schedule|shoot\s*prep)\b/i.test(probe) || /(تشغيل|عمليات|تنسيق)/.test(probe)) {
    return "operations";
  }
  return "general";
}

function normalizeTaskPriority(raw: unknown, fallbackText = ""): "low" | "medium" | "high" | "urgent" {
  const clean = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (VALID_TASK_PRIORITIES.has(clean)) {
    return clean as "low" | "medium" | "high" | "urgent";
  }
  if (clean === "normal" || clean === "med" || clean === "عادي") return "medium";
  if (clean === "critical" || clean === "asap" || clean === "p0" || clean === "عاجل" || clean === "مستعجل") {
    return "urgent";
  }
  if (clean === "important" || clean === "p1" || clean === "مهم") return "high";

  const probe = `${clean} ${fallbackText}`;
  if (/\b(urgent|asap|critical|immediately|rush)\b/i.test(probe) || /(عاجل|مستعجل|فورا|فوراً|ضروري جدا|حالا|حالاً)/.test(probe)) {
    return "urgent";
  }
  if (/\b(high\s*priority|high|important|priority)\b/i.test(probe) || /(أولوية عالية|اولوية عالية|مهم جداً|مهم جدا|مهم)/.test(probe)) {
    return "high";
  }
  if (/\b(low\s*priority|low|whenever|minor)\b/i.test(probe) || /(أولوية منخفضة|اولوية منخفضة|منخفض|غير عاجل)/.test(probe)) {
    return "low";
  }
  return "medium";
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function containsToken(haystackLower: string, needleLower: string): boolean {
  if (!needleLower || needleLower.length < 2) return false;
  if (/[\u0600-\u06FF]/.test(needleLower)) {
    return haystackLower.includes(needleLower);
  }
  const rx = new RegExp(`(^|[^a-z0-9])${escapeRegExp(needleLower)}($|[^a-z0-9])`, "i");
  return rx.test(haystackLower);
}

/**
 * Parses explicit (`YYYY-MM-DD`, `DD/MM/YYYY`) or relative (`today`, `tomorrow`, `بكرة`, `next week`, `in N days`)
 * due dates anchored strictly to `todayCairoYmd`.
 */
export function parseCairoDueDateFromText(
  text: string,
  todayCairoYmd: string,
): string | undefined {
  if (!text) return undefined;
  const trimmed = text.trim();

  // Direct ISO date
  const isoMatch = trimmed.match(/\b(20\d{2}-\d{2}-\d{2})\b/);
  if (isoMatch) return isoMatch[1];

  // DD/MM/YYYY or DD-MM-YYYY
  const dmyMatch = trimmed.match(/\b(\d{1,2})[/-](\d{1,2})[/-](20\d{2})\b/);
  if (dmyMatch) {
    const dd = Number(dmyMatch[1]);
    const mm = Number(dmyMatch[2]);
    const yyyy = Number(dmyMatch[3]);
    if (mm >= 1 && mm <= 12 && dd >= 1 && dd <= 31) {
      return `${yyyy}-${String(mm).padStart(2, "0")}-${String(dd).padStart(2, "0")}`;
    }
  }

  if (!/^\d{4}-\d{2}-\d{2}$/.test(todayCairoYmd)) return undefined;
  const lower = trimmed.toLowerCase();

  // Day after tomorrow (must check BEFORE tomorrow!)
  if (
    /\b(day\s+after\s+tomorrow|ba3d\s+bokra)\b/i.test(lower) ||
    /(بعد\s*بكرة|بعد\s*بكره|بعد\s*غد)/.test(trimmed)
  ) {
    return addDaysToYmd(todayCairoYmd, 2);
  }
  // Tomorrow
  if (
    /\b(tomorrow|tmrw|bokra|bukra)\b/i.test(lower) ||
    /(بكرة|بكره|غداً|غدا)/.test(trimmed)
  ) {
    return addDaysToYmd(todayCairoYmd, 1);
  }
  // Today
  if (
    /\b(today|tonight|eod|el\s*naharda|elnaharda|naharda)\b/i.test(lower) ||
    /(النهارده|النهاردة|اليوم)/.test(trimmed)
  ) {
    return todayCairoYmd;
  }
  // Next week
  if (
    /\bnext\s+week\b/i.test(lower) ||
    /(الأسبوع\s*الجاي|الاسبوع\s*الجاي|الأسبوع\s*القادم|الاسبوع\s*القادم)/.test(trimmed)
  ) {
    return addDaysToYmd(todayCairoYmd, 7);
  }
  // In N days / خلال N يوم / بعد N أيام
  const inDaysEn = lower.match(/\b(?:in|within|after)\s+(\d{1,2})\s+days?\b/i);
  if (inDaysEn) {
    const n = Number(inDaysEn[1]);
    if (n >= 1 && n <= 60) return addDaysToYmd(todayCairoYmd, n);
  }
  const inDaysAr = trimmed.match(/(?:خلال|بعد)\s*(\d{1,2})\s*(?:أيام|ايام|يوم)/);
  if (inDaysAr) {
    const n = Number(inDaysAr[1]);
    if (n >= 1 && n <= 60) return addDaysToYmd(todayCairoYmd, n);
  }

  return undefined;
}

function getAllRoster(ctx?: AdminAiWorkspaceContext): SafeWorkerRosterEntry[] {
  const byId = new Map<string, SafeWorkerRosterEntry>();
  for (const w of ctx?.ops?.approvedWorkerRoster ?? []) byId.set(w.id, w);
  for (const w of ctx?.hr?.approvedWorkerRoster ?? []) byId.set(w.id, w);
  return Array.from(byId.values());
}

function resolveWorkerMatchesFromRaw(
  raw: unknown,
  roster: SafeWorkerRosterEntry[],
): { ids: string[]; names: string[] } {
  const items: string[] = Array.isArray(raw)
    ? raw.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((x) => x.trim())
    : typeof raw === "string" && raw.trim()
      ? raw
          .split(/[,،&+]+/)
          .map((x) => x.trim())
          .filter(Boolean)
      : [];

  if (items.length === 0) return { ids: [], names: [] };

  const byId = new Map(roster.map((w) => [w.id, w]));
  const ids: string[] = [];
  const names: string[] = [];
  const seen = new Set<string>();

  for (const token of items) {
    const clean = token.trim();
    const direct = byId.get(clean);
    if (direct) {
      if (!seen.has(direct.id)) {
        seen.add(direct.id);
        ids.push(direct.id);
        names.push(direct.name);
      }
      continue;
    }

    if (roster.length === 0) {
      if (!seen.has(clean)) {
        seen.add(clean);
        ids.push(clean);
      }
      continue;
    }

    // Fuzzy match by full name, email prefix, or first name
    const lower = clean.toLowerCase();
    const matched =
      roster.find((w) => w.name.toLowerCase() === lower) ??
      roster.find((w) => w.emailPrefix && w.emailPrefix.toLowerCase() === lower) ??
      roster.find((w) => {
        const first = w.name.toLowerCase().split(/\s+/)[0] ?? "";
        return first.length >= 3 && (first === lower || lower === w.name.toLowerCase());
      }) ??
      roster.find(
        (w) =>
          lower.length >= 3 &&
          (w.name.toLowerCase().includes(lower) ||
            (w.emailPrefix && w.emailPrefix.toLowerCase().includes(lower))),
      );

    if (matched && !seen.has(matched.id)) {
      seen.add(matched.id);
      ids.push(matched.id);
      names.push(matched.name);
    }
  }

  return { ids: ids.slice(0, 20), names: names.slice(0, 20) };
}

function matchWorkersInText(
  text: string,
  roster: SafeWorkerRosterEntry[],
): { ids: string[]; names: string[] } {
  if (!text || roster.length === 0) return { ids: [], names: [] };
  const lower = text.toLowerCase();
  const ids: string[] = [];
  const names: string[] = [];
  const seen = new Set<string>();

  for (const w of roster) {
    const fullLower = w.name.toLowerCase();
    const firstLower = fullLower.split(/\s+/)[0] ?? "";
    const emailPref = (w.emailPrefix || "").toLowerCase();

    const matched =
      (fullLower.length >= 3 && containsToken(lower, fullLower)) ||
      (emailPref.length >= 3 && containsToken(lower, emailPref)) ||
      (firstLower.length >= 3 && containsToken(lower, firstLower));

    if (matched && !seen.has(w.id)) {
      seen.add(w.id);
      ids.push(w.id);
      names.push(w.name);
    }
  }
  return { ids: ids.slice(0, 10), names: names.slice(0, 10) };
}

function matchProjectInContext(
  rawId: string | undefined,
  rawName: string | undefined,
  probeText: string,
  ctx?: AdminAiWorkspaceContext,
): { id: string; name: string; accountId?: string } | null {
  const projects = ctx?.ops?.activeProjects ?? [];
  if (projects.length === 0) return null;

  if (rawId) {
    const byId = projects.find((p) => p.id === rawId);
    if (byId) return { id: byId.id, name: byId.name, accountId: byId.accountId };
  }

  const nameClean = (rawName || "").trim().toLowerCase();
  if (nameClean) {
    const exact = projects.find((p) => p.name.toLowerCase() === nameClean);
    if (exact) return { id: exact.id, name: exact.name, accountId: exact.accountId };
    const partial = projects.find(
      (p) =>
        p.name.toLowerCase().includes(nameClean) ||
        nameClean.includes(p.name.toLowerCase()) ||
        (p.client && p.client !== "—" && p.client.toLowerCase() === nameClean),
    );
    if (partial) return { id: partial.id, name: partial.name, accountId: partial.accountId };
  }

  if (probeText) {
    const lower = probeText.toLowerCase();
    // 1. Exact full project name match (longest name first so "ARC Launch Q4" beats "ARC")
    const sorted = [...projects].sort((a, b) => b.name.length - a.name.length);
    for (const p of sorted) {
      if (p.name.length >= 3 && containsToken(lower, p.name.toLowerCase())) {
        return { id: p.id, name: p.name, accountId: p.accountId };
      }
    }
    // 2. Client name match if unambiguous
    for (const p of sorted) {
      if (p.client && p.client !== "—" && p.client.length >= 3 && containsToken(lower, p.client.toLowerCase())) {
        return { id: p.id, name: p.name, accountId: p.accountId };
      }
    }
    // 3. Distinctive project token match (e.g. "ARC" for "ARC Launch")
    const stopWords = new Set(["the", "for", "project", "campaign", "launch", "studio", "social", "web", "app", "new", "task", "tasks"]);
    for (const p of sorted) {
      const tokens = p.name
        .toLowerCase()
        .split(/[\s\-_/]+/)
        .filter((tok) => tok.length >= 3 && !stopWords.has(tok));
      if (tokens.some((tok) => containsToken(lower, tok))) {
        return { id: p.id, name: p.name, accountId: p.accountId };
      }
    }
  }

  return null;
}

function matchAccountInContext(
  rawId: string | undefined,
  rawName: string | undefined,
  probeText: string,
  inheritedAccountId: string | undefined,
  ctx?: AdminAiWorkspaceContext,
): { id: string; name: string } | null {
  const accounts = ctx?.ops?.workspaceAccounts ?? [];
  if (accounts.length === 0) return null;

  if (rawId) {
    const byId = accounts.find((a) => a.id === rawId);
    if (byId) return { id: byId.id, name: byId.name };
  }
  if (inheritedAccountId) {
    const inherited = accounts.find((a) => a.id === inheritedAccountId);
    if (inherited) return { id: inherited.id, name: inherited.name };
  }

  const nameClean = (rawName || "").trim().toLowerCase();
  if (nameClean) {
    const exact = accounts.find((a) => a.name.toLowerCase() === nameClean);
    if (exact) return { id: exact.id, name: exact.name };
    const partial = accounts.find(
      (a) => a.name.toLowerCase().includes(nameClean) || nameClean.includes(a.name.toLowerCase()),
    );
    if (partial) return { id: partial.id, name: partial.name };
  }

  if (probeText) {
    const lower = probeText.toLowerCase();
    const sorted = [...accounts].sort((a, b) => b.name.length - a.name.length);
    for (const a of sorted) {
      if (a.name.length >= 3 && containsToken(lower, a.name.toLowerCase())) {
        return { id: a.id, name: a.name };
      }
    }
  }
  return null;
}

function sanitizeSubtaskStrings(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const text =
      typeof item === "string"
        ? item.trim()
        : item && typeof item === "object" && typeof (item as { title?: unknown }).title === "string"
          ? ((item as { title: string }).title).trim()
          : "";
    if (!text) continue;
    const clipped = text.slice(0, 140);
    const key = clipped.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clipped);
    if (out.length >= 10) break;
  }
  return out.length > 0 ? out : undefined;
}

/**
 * Strictly validates every action link against `/admin*` internal paths AND `isPathAllowedForRole`.
 */
export function sanitizeAdminAiActions(rawActions: unknown, role: AdminRole): AdminAiAction[] {
  if (!Array.isArray(rawActions)) return [];
  const out: AdminAiAction[] = [];
  const seenHref = new Set<string>();

  for (const item of rawActions) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const label = typeof rec.label === "string" ? rec.label.trim().slice(0, 64) : "";
    const rawHref = typeof rec.href === "string" ? rec.href.trim() : "";
    if (!label || !rawHref.startsWith("/admin")) continue;
    if (rawHref.includes("://") || rawHref.startsWith("//") || rawHref.includes("..")) continue;

    const pathnameOnly = rawHref.split("?")[0].split("#")[0].replace(/\/+$/, "") || "/";
    if (pathnameOnly === "/admin/login") continue;
    const matchedNav = findNavItem(pathnameOnly);
    if (!matchedNav || matchedNav.external || pathnameOnly !== matchedNav.href) continue;
    if (!isPathAllowedForRole(pathnameOnly, role)) continue;
    if (seenHref.has(rawHref)) continue;
    seenHref.add(rawHref);

    out.push({
      label,
      href: rawHref.slice(0, 180),
      kind: rec.kind === "filter" ? "filter" : "navigate",
    });
    if (out.length >= 6) break;
  }

  return out;
}

/**
 * Strictly validates a proposed confirmed-action draft against the caller's role & schema,
 * tolerating common LLM field aliases while enforcing strict `ops_admin` project/account ownership.
 */
export function sanitizeAdminAiDraft(
  rawDraft: unknown,
  role: AdminRole,
  ctx?: AdminAiWorkspaceContext,
): AdminAiDraft | null {
  if (!rawDraft || typeof rawDraft !== "object" || Array.isArray(rawDraft)) return null;
  const rec = rawDraft as Record<string, unknown>;
  const type = normalizeDraftType(rec.type);
  if (!type || !(type in DRAFT_ROLE_ALLOWLIST)) return null;
  if (!DRAFT_ROLE_ALLOWLIST[type].includes(role)) return null;

  const roster = getAllRoster(ctx);

  if (type === "create_task") {
    const rawTitle = rec.title ?? rec.name ?? rec.task ?? rec.taskTitle;
    const title = typeof rawTitle === "string" ? rawTitle.trim().slice(0, 140) : "";
    if (!title) return null;

    const rawDesc = rec.description ?? rec.details ?? rec.notes ?? rec.brief;
    const description = typeof rawDesc === "string" ? rawDesc.trim().slice(0, 1000) : "";
    const department = normalizeDepartment(rec.department ?? rec.team, `${title} ${description}`);
    const priority = normalizeTaskPriority(rec.priority ?? rec.urgency, `${title} ${description}`);

    const rawDue = rec.dueDate ?? rec.due ?? rec.deadline ?? rec.due_date;
    const dueDate =
      typeof rawDue === "string" && rawDue.trim()
        ? parseCairoDueDateFromText(rawDue, ctx?.todayCairoYmd ?? "")
        : undefined;

    const rawWorkers =
      rec.workerIds ?? rec.assignedTo ?? rec.assignees ?? rec.assignee ?? rec.workers ?? rec.worker;
    const resolvedWorkers = resolveWorkerMatchesFromRaw(rawWorkers, roster);

    const rawProjectId =
      typeof (rec.projectId ?? rec.project_id) === "string" &&
      String(rec.projectId ?? rec.project_id).trim()
        ? String(rec.projectId ?? rec.project_id).trim().slice(0, 80)
        : undefined;
    const rawProjectName =
      typeof (rec.projectName ?? rec.project) === "string" &&
      String(rec.projectName ?? rec.project).trim()
        ? String(rec.projectName ?? rec.project).trim().slice(0, 100)
        : undefined;

    // Resolve project against loaded context. For `ops_admin`, `ctx.ops.activeProjects` contains
    // ONLY this AM's owned projects, so any foreign projectId/projectName is strictly stripped.
    const matchedProject = matchProjectInContext(rawProjectId, rawProjectName, "", ctx);
    const projectId =
      role === "ops_admin"
        ? matchedProject?.id
        : matchedProject?.id ?? (ctx?.ops ? undefined : rawProjectId);
    const projectName =
      role === "ops_admin"
        ? matchedProject?.name
        : matchedProject?.name ?? rawProjectName;

    const rawAccountId =
      typeof (rec.accountId ?? rec.account_id) === "string" &&
      String(rec.accountId ?? rec.account_id).trim()
        ? String(rec.accountId ?? rec.account_id).trim().slice(0, 80)
        : undefined;
    const rawAccountName =
      typeof (rec.accountName ?? rec.account ?? rec.client) === "string" &&
      String(rec.accountName ?? rec.account ?? rec.client).trim()
        ? String(rec.accountName ?? rec.account ?? rec.client).trim().slice(0, 100)
        : undefined;

    const matchedAccount = matchAccountInContext(
      rawAccountId,
      rawAccountName,
      "",
      matchedProject?.accountId,
      ctx,
    );
    const accountId =
      role === "ops_admin"
        ? matchedAccount?.id
        : matchedAccount?.id ?? (ctx?.ops ? undefined : rawAccountId);
    const accountName =
      role === "ops_admin"
        ? matchedAccount?.name
        : matchedAccount?.name ?? rawAccountName;

    const subtasks = sanitizeSubtaskStrings(rec.subtasks ?? rec.checklist ?? rec.steps);

    return {
      type: "create_task",
      title,
      description,
      department,
      priority,
      ...(dueDate ? { dueDate } : {}),
      ...(resolvedWorkers.ids.length > 0
        ? {
            workerIds: resolvedWorkers.ids,
            assignedTo: resolvedWorkers.ids,
            ...(resolvedWorkers.names.length > 0
              ? { assignedWorkerNames: resolvedWorkers.names }
              : {}),
          }
        : {}),
      ...(projectId ? { projectId } : {}),
      ...(projectName ? { projectName } : {}),
      ...(accountId ? { accountId } : {}),
      ...(accountName ? { accountName } : {}),
      ...(subtasks ? { subtasks } : {}),
    };
  }

  if (type === "send_hr_alert") {
    const title = typeof rec.title === "string" ? rec.title.trim().slice(0, 120) : "";
    const message = typeof rec.message === "string" ? rec.message.trim().slice(0, 1000) : "";
    if (!title || !message) return null;
    const alertType =
      typeof rec.alertType === "string" && rec.alertType.trim()
        ? rec.alertType.trim().slice(0, 40)
        : "system_announcement";
    const prioRaw = typeof rec.priority === "string" ? rec.priority.trim().toLowerCase() : "high";
    const priority = (VALID_ALERT_PRIORITIES.has(prioRaw) ? prioRaw : "high") as "low" | "medium" | "high";
    const recipRaw = typeof rec.recipient === "string" ? rec.recipient.trim().toLowerCase() : "all";
    const recipient = (
      recipRaw === "department" || recipRaw === "individual" ? recipRaw : "all"
    ) as "all" | "department" | "individual";
    const deptRaw = typeof rec.department === "string" ? rec.department.trim().toLowerCase() : "";
    const department = VALID_DEPARTMENTS.has(deptRaw) ? deptRaw : undefined;
    const resolved = resolveWorkerMatchesFromRaw(rec.workerIds ?? rec.assignedTo, roster);
    const workerIds = resolved.ids.length > 0 ? resolved.ids : undefined;
    return {
      type: "send_hr_alert",
      title,
      message,
      alertType,
      priority,
      recipient: recipient === "individual" && !workerIds ? "all" : recipient,
      ...(department ? { department } : {}),
      ...(workerIds ? { workerIds } : {}),
    };
  }

  if (type === "client_reply_draft") {
    const subject = typeof rec.subject === "string" ? rec.subject.trim().slice(0, 140) : "MFT Studio Update";
    const body = typeof rec.body === "string" ? rec.body.trim().slice(0, 1600) : "";
    if (!body) return null;
    const language = rec.language === "ar" || isArabicText(body) ? "ar" : "en";
    return { type: "client_reply_draft", subject, body, language };
  }

  if (type === "hr_notice_draft") {
    const title = typeof rec.title === "string" ? rec.title.trim().slice(0, 140) : "HR Policy Notice";
    const body = typeof rec.body === "string" ? rec.body.trim().slice(0, 1600) : "";
    if (!body) return null;
    const policyClause =
      typeof rec.policyClause === "string" && rec.policyClause.trim()
        ? rec.policyClause.trim().slice(0, 80)
        : undefined;
    const language = rec.language === "ar" || isArabicText(body) ? "ar" : "en";
    return { type: "hr_notice_draft", title, body, ...(policyClause ? { policyClause } : {}), language };
  }

  return null;
}

/**
 * Sanitizes both batch `drafts[]` and single `draft` payloads into a clean, deduplicated array.
 */
export function sanitizeAdminAiDrafts(
  rawDrafts: unknown,
  rawSingleDraft: unknown,
  role: AdminRole,
  ctx?: AdminAiWorkspaceContext,
): AdminAiDraft[] {
  const candidates: unknown[] = [];
  if (Array.isArray(rawDrafts)) candidates.push(...rawDrafts);
  if (rawSingleDraft) candidates.push(rawSingleDraft);

  const out: AdminAiDraft[] = [];
  const seen = new Set<string>();
  for (const item of candidates) {
    const clean = sanitizeAdminAiDraft(item, role, ctx);
    if (!clean) continue;
    const key =
      clean.type === "create_task"
        ? `create_task:${clean.title.toLowerCase()}:${clean.projectId ?? ""}`
        : clean.type === "send_hr_alert"
          ? `send_hr_alert:${clean.title.toLowerCase()}`
          : `${clean.type}:${JSON.stringify(clean).slice(0, 120)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= MAX_BATCH_DRAFTS) break;
  }
  return out;
}

/**
 * Detects whether a user prompt is asking to create/assign one or more tasks
 * across English, Arabic, and Franco-Arabic phrasings.
 */
export function hasTaskCreationIntent(message: string): boolean {
  const trimmed = message.trim();
  if (!trimmed) return false;
  const q = trimmed.toLowerCase();

  // Exclude pure read/query/reporting questions about existing tasks
  if (
    /^(show|list|what|which|how many|summarize|summary|status|count|check)\b/i.test(q) &&
    !/\b(create|make|add|assign|draft|give|new|open|schedule)\b/i.test(q)
  ) {
    return false;
  }
  if (
    /^(اعرض|عرض|ما هي|ايه|كم|لخص|ملخص|حالة)\b/.test(trimmed) &&
    !/(اعمل|أنشئ|انشئ|ضيف|أضف|اضف|كلف|كلّف|ادي|إدي|جهز|إنشاء|انشاء)/.test(trimmed)
  ) {
    return false;
  }

  // English patterns
  if (
    /\b(create|make|add|draft|assign|give|schedule|open|log|set\s*up)\b[^.!?\n]{0,60}\b(a\s+|an\s+|new\s+|\d+\s+)?tasks?\b/i.test(
      q,
    ) ||
    /\bnew\s+tasks?\b/i.test(q) ||
    /\btasks?\s+(for|to)\s+\S+/i.test(q) ||
    /\bassign\s+(?!the\s+client\b).{2,80}\bto\s+\S+/i.test(q)
  ) {
    return true;
  }

  // Arabic patterns
  if (
    /(اعمل|إعمل|أنشئ|انشئ|ضيف|أضف|اضف|جهز|جهّز|اكتب|إنشاء|انشاء|كلف|كلّف|ادي|ادّي|إدي|عايز|محتاج|اريد|أريد)\s*(لي|ل|لـ)?\s*.{0,45}?(مهمة|مهمه|مهام|تاسك|تاسكات)/.test(
      trimmed,
    ) ||
    /(كلف|كلّف)\s+\S+\s+(بـ|ب|على)/.test(trimmed) ||
    /^(تاسك|مهمة|مهمه)\s+(جديدة|جديد|لـ|ل|عن)/.test(trimmed)
  ) {
    return true;
  }

  // Franco-Arabic patterns
  if (
    /\b(e3mel|a3mel|3ayz|3ayez|deef|dif|2a3mel|kallef|eddi|e3mely|a3mely)\b[^.!?\n]{0,45}\b(task|tasks|taskat|mohema|maham)\b/i.test(
      q,
    )
  ) {
    return true;
  }

  return false;
}

function cleanTaskTitle(raw: string, ar: boolean): string {
  let s = raw.trim();
  // Strip leading bullet / numbering
  s = s.replace(/^\s*(?:[-*•]+|\d+[.)\-:])\s*/, "");
  // Strip leading English command phrases
  s = s.replace(
    /^(?:please\s+|can\s+you\s+|could\s+you\s+)?(?:create|make|add|draft|assign|give|schedule|open|log|set\s*up|new)\s+(?:a\s+|an\s+|me\s+a\s+|new\s+)?(?:tasks?|directive)\s*(?:for|to|about|on|:|-|—)?\s*/i,
    "",
  );
  // Strip leading Franco-Arabic command phrases
  s = s.replace(
    /^(?:law\s+sama7t\s+)?(?:e3mel|a3mel|3ayz|3ayez|deef|dif|2a3mel|kallef|eddi|e3mely|a3mely)\s+(?:li\s+|l\s+)?(?:new\s+)?(?:task|tasks|taskat|mohema|maham)\s*(?:for|to|le|l|3an|:|-|—)?\s*/i,
    "",
  );
  // Strip leading Arabic command phrases
  s = s.replace(
    /^(?:لو\s*سمحت\s+|من\s*فضلك\s+)?(?:اعمل|إعمل|أنشئ|انشئ|ضيف|أضف|اضف|جهز|جهّز|اكتب|إنشاء|انشاء|كلف|كلّف|ادي|ادّي|إدي|عايز|محتاج|اريد|أريد)\s*(?:لي\s+|ل\s+)?(?:مهمة|مهمه|تاسك)\s*(?:جديدة|جديد)?\s*(?:عن|لـ|ل|بـ|ب|:|-|—)?\s*/i,
    "",
  );
  // Strip trailing inline priority/due modifiers so the title stays crisp
  s = s
    .replace(/\s*\b(?:due|deadline|by)\s+(?:20\d{2}-\d{2}-\d{2}|tomorrow|today|day\s+after\s+tomorrow|next\s+week|in\s+\d+\s+days?)\b.*$/i, "")
    .replace(/\s*(?:بكرة|بكره|غداً|غدا|النهارده|النهاردة|اليوم|عاجل|مستعجل)\s*$/i, "")
    .replace(/^[:\-—–,\s]+|[:\-—–,\s]+$/g, "")
    .trim();

  if (!s) return ar ? "مهمة تشغيل جديدة" : "New Studio Task";
  // Capitalize first Latin letter cleanly
  if (/^[a-z]/.test(s)) {
    s = s.charAt(0).toUpperCase() + s.slice(1);
  }
  return s.slice(0, 120);
}

function extractInlineSubtasks(text: string): { mainText: string; subtasks: string[] } {
  const markerRx = /\b(?:subtasks?|steps?|checklist)\s*[:\-]\s*([\s\S]+)$/i;
  const arMarkerRx = /(?:مهام\s*فرعية|خطوات|تشيكلست)\s*[:\-]\s*([\s\S]+)$/;
  const match = text.match(markerRx) ?? text.match(arMarkerRx);
  if (!match || typeof match.index !== "number") {
    return { mainText: text, subtasks: [] };
  }
  const mainText = text.slice(0, match.index).trim();
  const tail = (match[1] ?? "").trim();
  const rawParts = tail
    .split(/\n|;|،|,/)
    .map((x) => x.replace(/^\s*(?:[-*•]+|\d+[.)\-:])\s*/, "").trim())
    .filter((x) => x.length >= 2);
  return { mainText, subtasks: rawParts.slice(0, 10) };
}

function splitMultiTaskSegments(message: string): { header: string; items: string[] } {
  const lines = message
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  // Case A: Explicit subtask section inside a single task — do NOT split into multiple top-level tasks
  if (/(?:\b(?:subtasks?|steps?|checklist)\b|مهام\s*فرعية|خطوات)\s*[:\-]/i.test(message)) {
    return { header: "", items: [message.trim()] };
  }

  // Case B: Multiple bullet or numbered lines
  const bulletLines = lines.filter((l) => /^(?:[-*•]+|\d+[.)\-:])\s+\S/.test(l));
  if (bulletLines.length >= 2) {
    const firstBulletIdx = lines.findIndex((l) => /^(?:[-*•]+|\d+[.)\-:])\s+\S/.test(l));
    const header = lines.slice(0, firstBulletIdx).join(" ").trim();
    return { header, items: bulletLines.slice(0, MAX_BATCH_DRAFTS) };
  }

  // Case C: Single line with inline numbered items: "Create 2 tasks: 1. Design banner 2. Write copy"
  const inlineNumbered = message.match(/(?:^|[\s:])1[.)\-]\s+[\s\S]+?\s+2[.)\-]\s+/);
  if (inlineNumbered) {
    const idx1 = message.search(/(?:^|[\s:])1[.)\-]\s+/);
    const header = idx1 > 0 ? message.slice(0, idx1).trim() : "";
    const tail = message.slice(Math.max(0, idx1)).trim();
    const parts = tail
      .split(/(?:^|\s+)\d+[.)\-]\s+/)
      .map((p) => p.trim())
      .filter(Boolean);
    if (parts.length >= 2) {
      return { header, items: parts.slice(0, MAX_BATCH_DRAFTS) };
    }
  }

  // Case D: Explicit multi-task header + semicolon or newline list: "Create 3 tasks for ARC: Design hero; Shoot reel; Launch ads"
  const multiHeaderRx =
    /^([^:\n]*(?:\b(?:\d+\s+)?tasks\b|\b\d+\s+taskat\b|(?:مهام|تاسكات|\d+\s*(?:تاسك|مهمة|مهمه)))[^:\n]*):\s*([\s\S]+)$/i;
  const multiMatch = message.match(multiHeaderRx);
  if (multiMatch) {
    const header = multiMatch[1].trim();
    const body = multiMatch[2].trim();
    const parts = body
      .split(/\r?\n|;|؛/)
      .map((p) => p.replace(/^\s*(?:[-*•]+|\d+[.)\-:])\s*/, "").trim())
      .filter((p) => p.length >= 2);
    if (parts.length >= 2) {
      return { header, items: parts.slice(0, MAX_BATCH_DRAFTS) };
    }
  }

  return { header: "", items: [message.trim()] };
}

/**
 * Deterministic bilingual EN/AR/Franco-Arabic prompt-to-task extractor.
 * Produces 1..8 sanitized `AdminAiCreateTaskDraft` objects strictly scoped to `ctx.role`.
 */
export function parseTaskDraftsFromPrompt(
  message: string,
  ctx: AdminAiWorkspaceContext,
): AdminAiCreateTaskDraft[] {
  const role = ctx.role;
  if (!DRAFT_ROLE_ALLOWLIST.create_task.includes(role)) return [];

  const ar = isArabicText(message);
  const roster = getAllRoster(ctx);
  const { header, items } = splitMultiTaskSegments(message);

  // Shared defaults parsed from the batch header (if present)
  const sharedWorkers = header ? matchWorkersInText(header, roster) : { ids: [], names: [] };
  const sharedProject = header ? matchProjectInContext(undefined, undefined, header, ctx) : null;
  const sharedAccount = header
    ? matchAccountInContext(undefined, undefined, header, sharedProject?.accountId, ctx)
    : null;
  const sharedDue = header ? parseCairoDueDateFromText(header, ctx.todayCairoYmd) : undefined;
  const sharedPrio = header ? normalizeTaskPriority("", header) : undefined;

  const out: AdminAiCreateTaskDraft[] = [];
  for (const rawItem of items) {
    const { mainText, subtasks } = extractInlineSubtasks(rawItem);
    const title = cleanTaskTitle(mainText, ar);
    const probe = `${mainText} ${subtasks.join(" ")} ${header}`.trim();

    const itemWorkers = matchWorkersInText(mainText, roster);
    const workerIds = itemWorkers.ids.length > 0 ? itemWorkers.ids : sharedWorkers.ids;

    const itemProject = matchProjectInContext(undefined, undefined, mainText, ctx) ?? sharedProject;
    const itemAccount =
      matchAccountInContext(undefined, undefined, mainText, itemProject?.accountId, ctx) ??
      sharedAccount;

    const dueDate = parseCairoDueDateFromText(mainText, ctx.todayCairoYmd) ?? sharedDue;
    const itemPrioExplicit = normalizeTaskPriority("", mainText);
    const priority =
      itemPrioExplicit !== "medium"
        ? itemPrioExplicit
        : sharedPrio && sharedPrio !== "medium"
          ? sharedPrio
          : itemPrioExplicit;
    let department = normalizeDepartment("", probe);
    if (department === "general" && workerIds.length > 0) {
      const primaryWorker = roster.find((w) => w.id === workerIds[0]);
      if (primaryWorker?.department) {
        department = normalizeDepartment(primaryWorker.department, "");
      }
    }

    const candidate = sanitizeAdminAiDraft(
      {
        type: "create_task",
        title,
        description: ar
          ? `تم تجهيز المهمة تلقائياً من طلب الأدمن: ${rawItem.trim()}`
          : `Prepared from admin prompt: ${rawItem.trim()}`,
        department,
        priority,
        ...(dueDate ? { dueDate } : {}),
        ...(workerIds.length > 0 ? { workerIds } : {}),
        ...(itemProject ? { projectId: itemProject.id, projectName: itemProject.name } : {}),
        ...(itemAccount ? { accountId: itemAccount.id, accountName: itemAccount.name } : {}),
        ...(subtasks.length > 0 ? { subtasks } : {}),
      },
      role,
      ctx,
    );

    if (candidate && candidate.type === "create_task") {
      out.push(candidate);
    }
    if (out.length >= MAX_BATCH_DRAFTS) break;
  }

  return out;
}

/**
 * Builds the concise role-scoped system prompt for external LLMs (keeps total prompt well inside Groq 8K TPM).
 */
export function buildAdminSystemPrompt(role: AdminRole, serializedContext: string): string {
  const allowedDraftTypes = Object.entries(DRAFT_ROLE_ALLOWLIST)
    .filter(([, roles]) => roles.includes(role))
    .map(([t]) => t)
    .join(", ");

  const roleBoundary =
    role === "ops_admin"
      ? "ROLE BOUNDARY (ops_admin): You ONLY handle this Account Manager's own My Workspace (/admin/workspace) and scoped Projects (/admin/projects): their own client Accounts, their own Projects, and their own Tasks. Politely decline HR payroll/attendance/exceptions/reimbursements, Client Submissions/Leads, Client Portals, or any other Account Manager's accounts/projects/tasks."
      : role === "hr_admin"
        ? "ROLE BOUNDARY (hr_admin): You ONLY handle Workers, Attendance/Work Sessions, HR Dashboard, Exceptions, Reimbursements, Reports, and HR-POL-2026 Policy. Politely decline Client Portal, Submissions/Leads, or Ops-only Project/Task management."
        : "ROLE (super_admin): Full visibility across Operations, Clients, People, Attendance, HR-POL-2026, and Activity.";

  const tasksHref = role === "ops_admin" ? "/admin/workspace?tab=tasks" : "/admin/tasks";
  const taskSchemaGuidance =
    role === "hr_admin"
      ? [
          "5. Optionally append at the very end a fenced JSON block:",
          "```mft-actions",
          '{"actions":[{"label":"HR Dashboard","href":"/admin/hr","kind":"navigate"}],"draft":null}',
          "```",
        ]
      : [
          "5. Whenever the user asks to create, add, or assign task(s) (in English, Arabic, or Franco-Arabic), ALWAYS append at the very end a valid `mft-actions` JSON block using exact IDs from the LIVE WORKSPACE SNAPSHOT:",
          "Single task example:",
          "```mft-actions",
          `{"actions":[{"label":"Open Tasks","href":"${tasksHref}","kind":"navigate"}],"draft":{"type":"create_task","title":"Design May Reels Cover","description":"Create 5 reel covers for launch","department":"design","priority":"high","dueDate":"YYYY-MM-DD","workerIds":["<workerId>"],"projectId":"<projectId>","accountId":"<accountId>","subtasks":["Export 9:16","Send for review"]}}`,
          "```",
          'For 2+ tasks in one prompt, return `"drafts":[{...},{...}]` (each with `"type":"create_task"`).',
          "Allowed departments: development, design, marketing, management, operations, general. Allowed priorities: low, medium, high, urgent.",
        ];

  return [
    "You are MFT Super AI, the executive operations & HR copilot inside MFT Studio OS.",
    roleBoundary,
    "RULES:",
    "1. Reply concisely in the SAME language as the user (Arabic RTL or English LTR) using clean markdown bullets.",
    "2. Base every number and name STRICTLY on the LIVE WORKSPACE SNAPSHOT below. Never invent workers, tasks, or metrics.",
    "3. Never claim you modified Firestore directly — when asked to create task(s), send an HR alert, or draft a client/HR message, ALWAYS emit the structured card inside the `mft-actions` block so the admin can create it in 1 click.",
    `4. Allowed draft types for this role: [${allowedDraftTypes}].`,
    ...taskSchemaGuidance,
    "LIVE WORKSPACE SNAPSHOT:",
    serializedContext,
  ].join("\n");
}

function detectRoleBoundaryViolation(message: string, role: AdminRole): "hr_denied" | "ops_denied" | null {
  const q = message.toLowerCase();
  if (role === "ops_admin") {
    const asksHr =
      /\b(payroll|salary|salaries|hourly\s*rate|attendance|work\s*sessions?|reimbursement|exception|overtime|late\s*workers?|hr[\s-]*pol|leave\s*balance|annual\s*leave|who\s+is\s+online|who\s+is\s+late)\b/i.test(
        q,
      ) ||
      /(مرتب|رواتب|كشف المرتبات|الحضور|الانصراف|متأخرين|أوفرتايم|إجازة|إجازات|استئذان|مصاريف|عهدة|لائحة|مين أونلاين|مين متصل|تنبيه موظفين)/.test(
        message,
      );
    if (asksHr) return "hr_denied";
  }
  if (role === "hr_admin") {
    const asksOps =
      hasTaskCreationIntent(message) ||
      /\b(client\s*portal|rollout|submission|inbound\s*lead|leads|strapi|create\s+task|new\s+task|project\s*board|overdue\s*tasks?|pending[\s-]*approval\s*tasks?|client\s*reply)\b/i.test(
        q,
      ) ||
      /(بورتال العميل|عملاء جدد|ليدز|طلبات العملاء|إنشاء مهمة|اعمل مهمة|اعمل تاسك|ضيف تاسك|تاسك جديد|المشاريع|مهام متأخرة|رد على عميل)/.test(
        message,
      );
    if (asksOps) return "ops_denied";
  }
  return null;
}

/**
 * Deterministic local analyzer + bilingual HR-POL-2026 & Studio Ops assistant.
 */
export function runAdminAiLocal(
  message: string,
  ctx: AdminAiWorkspaceContext,
): {
  reply: string;
  actions: AdminAiAction[];
  draft: AdminAiDraft | null;
  drafts: AdminAiDraft[];
} {
  const ar = isArabicText(message);
  const q = message.toLowerCase();
  const role = ctx.role;
  const canOps = role === "super_admin" || role === "ops_admin";
  const canHr = role === "super_admin" || role === "hr_admin";

  // 1. Strict role boundary enforcement
  const violation = detectRoleBoundaryViolation(message, role);
  if (violation === "hr_denied") {
    return {
      reply: ar
        ? "صلاحية حسابك الحالية هي **مدير الحسابات (`ops_admin`)**، لذلك بيانات الحضور والرواتب والاستثناءات والمصاريف (HR) متاحة فقط لحساب **HR Admin** أو **Super Admin**.\n\nأقدر أساعدك فوراً داخل **مساحة عملي (My Workspace)** في حساباتك، مشاريعك، ومهام فريقك."
        : "Your current role is **Account Manager (`ops_admin`)**, so HR attendance, payroll, exceptions, and reimbursements are restricted to **HR Admin** or **Super Admin**.\n\nI can help immediately inside **My Workspace** with your own Accounts, Projects, and Tasks.",
      actions: sanitizeAdminAiActions(
        [
          { label: ar ? "مساحة عملي" : "My Workspace", href: "/admin/workspace" },
          { label: ar ? "مشاريعي" : "My Projects", href: "/admin/workspace?tab=projects" },
          { label: ar ? "مهامي" : "My Tasks", href: "/admin/workspace?tab=tasks" },
        ],
        role,
      ),
      draft: null,
      drafts: [],
    };
  }
  if (violation === "ops_denied") {
    return {
      reply: ar
        ? "صلاحية حسابك الحالية هي **الموارد البشرية (`hr_admin`)**، لذلك إدارة المشاريع والمهام وطلبات العملاء وبورتال العملاء متاحة فقط لحساب **Ops Admin** أو **Super Admin**.\n\nأقدر أساعدك فوراً في الحضور اليومي، المتأخرين، الأوفرتايم، الاستثناءات، المصاريف، ولائحة HR-POL-2026."
        : "Your current role is **People & HR (`hr_admin`)**, so Projects, Tasks, Client Submissions, and Client Portals are restricted to **Ops Admin** or **Super Admin**.\n\nI can help immediately with Today's Attendance, Late/Idle staff, Exceptions, Reimbursements, Reports, and HR-POL-2026.",
      actions: sanitizeAdminAiActions(
        [
          { label: ar ? "لوحة HR" : "HR Dashboard", href: "/admin/hr" },
          { label: ar ? "جلسات العمل" : "Work Sessions", href: "/admin/work-sessions" },
          { label: ar ? "الاستثناءات" : "Exceptions", href: "/admin/exceptions?status=pending" },
        ],
        role,
      ),
      draft: null,
      drafts: [],
    };
  }

  // 2. Confirmed Draft Intents (never mutates DB directly — produces 1-click cards)
  if (canOps && hasTaskCreationIntent(message)) {
    const taskDrafts = parseTaskDraftsFromPrompt(message, ctx);
    if (taskDrafts.length > 0) {
      const first = taskDrafts[0];
      const reply =
        taskDrafts.length === 1
          ? ar
            ? `جهزت لك المهمة أدناه (**${first.title}**). راجع التفاصيل أو عدّلها واضغط **إنشاء المهمة** لحفظها فوراً.`
            : `I prepared your task card below (**${first.title}**). Review or edit any field and click **Create Task** to save it immediately.`
          : ar
            ? `جهزت لك **${taskDrafts.length} مهام** أدناه:\n${taskDrafts.map((t, i) => `${i + 1}. **${t.title}**`).join("\n")}\n\nراجعها واضغط **إنشاء الكل (${taskDrafts.length})** أو أنشئ كل مهمة على حدة.`
            : `I prepared **${taskDrafts.length} task cards** below:\n${taskDrafts.map((t, i) => `${i + 1}. **${t.title}**`).join("\n")}\n\nReview or tweak any field and click **Create All (${taskDrafts.length}) Tasks** or create individually.`;

      return {
        reply,
        actions: sanitizeAdminAiActions(
          role === "ops_admin"
            ? [{ label: ar ? "مهامي" : "My Tasks", href: "/admin/workspace?tab=tasks" }]
            : [{ label: ar ? "كل المهام" : "All Tasks", href: "/admin/tasks" }],
          role,
        ),
        draft: first,
        drafts: taskDrafts,
      };
    }
  }

  if (
    canHr &&
    (/\b(send|draft|broadcast|write)\s+(an?\s+)?(hr\s+)?(alert|announcement|reminder)\b/i.test(q) ||
      /(ابعت|ارسل|أرسل|جهز|اعمل)\s*(لي\s*)?(تنبيه|إعلان|اعلان|تذكير)\s*(للموظفين|للفريق|عام|HR)?/.test(message))
  ) {
    const draft = sanitizeAdminAiDraft(
      {
        type: "send_hr_alert",
        title: ar ? "تنبيه هام من إدارة الموارد البشرية" : "Important HR Studio Notice",
        message: ar
          ? `يرجى الالتزام بمواعيد الحضور الرسمية (${ctx.hr?.hrSettings.shiftStartTime || "10:00"}–${ctx.hr?.hrSettings.lateCutoffTime || "11:00"} بتوقيت القاهرة) وتأكيد حضور الساعتين الدوري. (${message.trim()})`
          : `Please ensure timely shift clock-in (${ctx.hr?.hrSettings.shiftStartTime || "10:00"}–${ctx.hr?.hrSettings.lateCutoffTime || "11:00"} Cairo) and 2-hour check-in confirmation. (${message.trim()})`,
        alertType: "system_announcement",
        priority: "high",
        recipient: "all",
      },
      role,
      ctx,
    );
    return {
      reply: ar
        ? "جهزت مسودة التنبيه أدناه للموظفين. لن يتم إرسال أي إشعار إلا بعد مراجعتك والضغط على **تأكيد الإرسال**."
        : "I drafted an HR alert below. Nothing is sent until you review it and click **Confirm & Send Alert**.",
      actions: sanitizeAdminAiActions([{ label: ar ? "لوحة HR" : "HR Dashboard", href: "/admin/hr" }], role),
      draft,
      drafts: draft ? [draft] : [],
    };
  }

  if (
    canOps &&
    (/\b(client\s+reply|reply\s+to\s+(the\s+)?client|draft\s+(a\s+)?(client|lead)\s+(reply|email|message))\b/i.test(q) ||
      /(رد\s*على\s*(ال)?عميل|رسالة\s*ل(ل)?عميل|اكتب\s*رد\s*عميل)/.test(message))
  ) {
    const lead = ctx.ops?.latestSubmissions[0];
    const draft = sanitizeAdminAiDraft(
      {
        type: "client_reply_draft",
        subject: ar ? "تحديث من فريق MFT Studio" : "Update from MFT Studio",
        body: ar
          ? `أهلاً ${lead?.name ? `أ/ ${lead.name}` : "حضرتك"}،\n\nشكراً لتواصلك مع فريق MFT Studio. تم استلام طلبك وجارٍ مراجعة كافة التفاصيل، وسنتواصل معك خلال ساعات العمل لتحديد الخطوات القادمة والجدول الزمني.\n\nخالص التحية،\nفريق MFT Studio`
          : `Hi ${lead?.name || "there"},\n\nThank you for reaching out to MFT Studio. We have received your inquiry and are reviewing the details. We will follow up shortly with our recommended plan and timeline.\n\nBest regards,\nMFT Studio Team`,
        language: ar ? "ar" : "en",
      },
      role,
      ctx,
    );
    return {
      reply: ar
        ? "جهزت لك مسودة رد جاهزة للنسخ والتعديل للعميل."
        : "Here is a ready-to-copy client reply draft you can customize before sending.",
      actions: sanitizeAdminAiActions(
        role === "ops_admin"
          ? [{ label: ar ? "حساباتي" : "My Accounts", href: "/admin/workspace?tab=accounts" }]
          : [
              { label: ar ? "طلبات العملاء" : "Submissions", href: "/admin/submissions?status=new" },
              { label: ar ? "بورتال العملاء" : "Client Portal", href: "/admin/client-portal" },
            ],
        role,
      ),
      draft,
      drafts: draft ? [draft] : [],
    };
  }

  if (
    canHr &&
    (/\b(hr\s+notice|warning\s+letter|policy\s+notice|draft\s+(a\s+)?(notice|memo|warning))\b/i.test(q) ||
      /(مسودة\s*(إنذار|انذار|إخطار|مذكرة)|اكتب\s*(إنذار|انذار|إخطار|مذكرة))/.test(message))
  ) {
    const draft = sanitizeAdminAiDraft(
      {
        type: "hr_notice_draft",
        title: ar ? "إخطار إداري وفق لائحة HR-POL-2026" : "HR Administrative Notice (HR-POL-2026)",
        policyClause: "HR-POL-2026 · Attendance & Overtime",
        body: ar
          ? "السيد/السيدة الموظف،\n\nنود التذكير بالالتزام بضوابط الحضور والانصراف المعتمدة في لائحة HR-POL-2026 (نافذة الحضور 10:00–11:00 صباحاً بتوقيت القاهرة، تسجيل دخول واحد يومياً، وعدم احتساب أي ساعات إضافية إلا بموافقة إدارية مسبقة).\n\nإدارة الموارد البشرية — MFT Studio"
          : "Dear Team Member,\n\nThis notice serves as a reminder of HR-POL-2026 attendance guidelines (10:00–11:00 Cairo on-time window, single daily shift clock-in, and prior admin approval required for all overtime).\n\nPeople & HR — MFT Studio",
        language: ar ? "ar" : "en",
      },
      role,
      ctx,
    );
    return {
      reply: ar
        ? "جهزت لك مسودة الإخطار الإداري بناءً على لائحة HR-POL-2026 — يمكنك نسخها أو تحويلها إلى تنبيه مباشر."
        : "I prepared an HR policy notice draft aligned with HR-POL-2026 — you can copy it directly.",
      actions: sanitizeAdminAiActions([{ label: ar ? "مختبر اللائحة" : "Policy Lab", href: "/admin/hr/policy-lab" }], role),
      draft,
      drafts: draft ? [draft] : [],
    };
  }

  // 3. HR-POL-2026 Policy Q&A
  if (
    canHr &&
    (/\b(hr[\s-]*pol|policy|probation|accrual|carry[\s-]*over|1\.35|1\.7|240|permission\s*quota|check[\s-]*in\s*rule)\b/i.test(
      q,
    ) ||
      /(لائحة|سياسة|قواعد|فترة التجربة|رصيد الإجازات|الإضافي|ساعات إضافية|حد الأذونات|240|شيك إن|تأخير|خصم)/.test(
        message,
      ))
  ) {
    const h = ctx.hr;
    const reply = ar
      ? [
          "**ملخص لائحة HR-POL-2026 المفعّلة في النظام:**",
          `- **الحضور والتأخير:** نافذة الحضور المرن من **${h?.hrSettings.shiftStartTime || "10:00"}** حتى **${h?.hrSettings.lateCutoffTime || "11:00"}** بتوقيت القاهرة. من **11:01** يُحتسب تأخير (الحد الأدنى 30 دقيقة ثم مضاعفات 15 دقيقة حتى 120 دقيقة كحد أقصى في المرة).`,
          "- **حصص الأذونات الشهرية:** بحد أقصى **4 أذونات** وإجمالي **240 دقيقة** شهرياً. التأخير غير المغطى حتى 12:00 = **0.25 يوم**، وبعد 12:00 = **0.5 يوم**.",
          `- **الشيفت وتأكيد الحضور:** **${h?.hrSettings.standardHours || 8} ساعات** عمل، **تسجيل دخول واحد فقط في اليوم** بتوقيت القاهرة، وتأكيد حضور دوري كل **ساعتين** (نافذة 10 دقائق).`,
          "- **الأوفرتايم (الإضافي):** **لا يُحتسب ولا يمدد الشيفت إلا بعد موافقة الأدمن** (1.35x نهاري، 1.70x ليلي من 18:00 حتى 06:00).",
          "- **الإجازات السنوية:** فترة تجربة **6 شهور**، بعدها **1.25 يوم/شهر** في السنة الأولى (15 يوم) و**1.75 يوم/شهر** من السنة الثانية (21 يوم)، بحد ترحيل قانوني **7 أيام**.",
        ].join("\n")
      : [
          "**Active HR-POL-2026 Policy Summary:**",
          `- **Attendance & Lateness:** Flexible on-time window **${h?.hrSettings.shiftStartTime || "10:00"}–${h?.hrSettings.lateCutoffTime || "11:00"} Cairo**. At **11:01+**, lateness applies (30m floor, 15m increments, 120m max single permission).`,
          "- **Monthly Permission Quota:** Max **4 permissions** / **240 minutes** total per cycle. Uncovered late <=12:00 = **0.25 day**, >12:00 = **0.5 day**.",
          `- **Shift & Check-In:** **${h?.hrSettings.standardHours || 8}h** shift, strictly **1 shift clock-in per Cairo day**, and 2-hour active-presence check-in (10-minute confirmation window).`,
          "- **Overtime:** **Admin-approved ONLY** before extending shifts or pay (**1.35x** day, **1.70x** night 18:00–06:00).",
          "- **Annual Leave:** **6-month probation**, then **1.25d/mo** in Year 1 (15d) and **1.75d/mo** in Year 2+ (21d), legal carry-over cap **7 days**.",
        ].join("\n");
    return {
      reply,
      actions: sanitizeAdminAiActions(
        [
          { label: ar ? "مختبر اللائحة" : "Policy Lab", href: "/admin/hr/policy-lab" },
          { label: ar ? "الاستثناءات المعلقة" : "Pending Exceptions", href: "/admin/exceptions?status=pending" },
        ],
        role,
      ),
      draft: null,
      drafts: [],
    };
  }

  // 4. HR Live Attendance / Late / Idle / Online
  if (
    canHr &&
    ctx.hr &&
    (/\b(online|active|attendance|late|idle|who\s+clocked|sessions?)\b/i.test(q) ||
      /(أونلاين|اونلاين|متصل|حضور|متأخر|خامل|شغالين|جلسات)/.test(message))
  ) {
    const h = ctx.hr;
    const onlineList =
      h.liveOnlineWorkers.length > 0
        ? h.liveOnlineWorkers
            .slice(0, 10)
            .map((w) => `- **${w.name}** (${w.department}) — ${ar ? "دخول" : "in"} ${w.clockIn} · ${w.hours}h${w.idle ? " ⚠️ IDLE" : ""}`)
            .join("\n")
        : ar
          ? "- لا يوجد موظفون في وردية نشطة حالياً اليوم."
          : "- No workers are currently in an active shift today.";
    const lateLine =
      h.lateTodayWorkers.length > 0
        ? h.lateTodayWorkers.map((w) => `${w.name} (${w.clockIn})`).join(", ")
        : ar
          ? "لا يوجد متأخرون اليوم"
          : "None today";
    const reply = ar
      ? `**ملخص الحضور المباشر ليوم ${ctx.todayCairoYmd} (${ctx.cairoTimeLabel} القاهرة):**\n- إجمالي الموظفين المعتمدين: **${h.approvedWorkersCount}** | سجّلوا حضور اليوم: **${h.todaySessionsCount}** | متصلون الآن: **${h.liveOnlineWorkers.length}** | خاملون (Idle): **${h.idleTodayWorkers.length}**\n- المتأخرون اليوم (${h.lateTodayWorkers.length}): ${lateLine}\n\n**المتصلون الآن:**\n${onlineList}`
      : `**Live Attendance Snapshot — ${ctx.todayCairoYmd} (${ctx.cairoTimeLabel} Cairo):**\n- Approved staff: **${h.approvedWorkersCount}** | Clocked in today: **${h.todaySessionsCount}** | Active now: **${h.liveOnlineWorkers.length}** | Idle: **${h.idleTodayWorkers.length}**\n- Late today (${h.lateTodayWorkers.length}): ${lateLine}\n\n**Currently Active:**\n${onlineList}`;
    return {
      reply,
      actions: sanitizeAdminAiActions(
        [
          { label: ar ? "جلسات العمل" : "Work Sessions", href: "/admin/work-sessions", kind: "navigate" },
          ...(h.idleTodayWorkers.length > 0
            ? [{ label: ar ? "الخاملون الآن" : "Filter Idle", href: "/admin/work-sessions?status=idle", kind: "filter" as const }]
            : []),
          { label: ar ? "لوحة HR" : "HR Dashboard", href: "/admin/hr", kind: "navigate" },
        ],
        role,
      ),
      draft: null,
      drafts: [],
    };
  }

  // 5. HR Pending Exceptions / Overtime / Reimbursements / Pending Workers
  if (
    canHr &&
    ctx.hr &&
    (/\b(exception|overtime|reimbursement|expense|pending\s*worker|leave\s*request)\b/i.test(q) ||
      /(استثناء|أوفرتايم|اوفر تايم|مصاريف|عهدة|موافقات|موظفين جدد|طلبات معلقة)/.test(message))
  ) {
    const h = ctx.hr;
    const exLines =
      h.pendingExceptions.length > 0
        ? h.pendingExceptions
            .slice(0, 8)
            .map((e) => `- **${e.workerName}** — \`${e.type}\`${e.minutes ? ` (${e.minutes}m)` : ""} · ${e.date}`)
            .join("\n")
        : ar
          ? "- لا توجد استثناءات معلقة."
          : "- No pending exception requests.";
    const reimbLines =
      h.pendingReimbursements.length > 0
        ? h.pendingReimbursements
            .slice(0, 6)
            .map((r) => `- **${r.workerName}** — ${r.type} · **${r.amount} EGP** (${r.stage})`)
            .join("\n")
        : ar
          ? "- لا توجد مطالبات مصاريف معلقة."
          : "- No pending reimbursement claims.";
    const reply = ar
      ? `**قائمة المراجعات المعلقة في HR:**\n- موظفون بانتظار الاعتماد: **${h.pendingWorkersCount}**\n- استثناءات وأوفرتايم معلقة: **${h.pendingExceptionsCount}**\n${exLines}\n\n- مطالبات مصاريف معلقة: **${h.pendingReimbursementsCount}**\n${reimbLines}`
      : `**Pending HR Review Queue:**\n- Workers awaiting approval: **${h.pendingWorkersCount}**\n- Pending exceptions & overtime: **${h.pendingExceptionsCount}**\n${exLines}\n\n- Pending reimbursements: **${h.pendingReimbursementsCount}**\n${reimbLines}`;
    return {
      reply,
      actions: sanitizeAdminAiActions(
        [
          { label: ar ? "الاستثناءات المعلقة" : "Pending Exceptions", href: "/admin/exceptions?status=pending", kind: "filter" },
          { label: ar ? "المصاريف" : "Reimbursements", href: "/admin/reimbursements", kind: "navigate" },
          ...(h.pendingWorkersCount > 0
            ? [{ label: ar ? "اعتماد الموظفين" : "Pending Workers", href: "/admin/workers?status=pending", kind: "filter" as const }]
            : []),
        ],
        role,
      ),
      draft: null,
      drafts: [],
    };
  }

  // 5b. Super Admin Shared Accounts / Overlapping AMs Query
  if (
    role === "super_admin" &&
    ctx.ops &&
    (/\b(shared\s+accounts?|shared\s+projects?|same\s+account|working\s+together|both\s+(ams?|working|account\s+managers?)|overlap|co-?work)\b/i.test(
      q,
    ) ||
      /(نفس\s*الحساب|حسابات\s*مشتركة|مشاريع\s*مشتركة|شغالين\s*(سوا|مع\s*بعض|على\s*نفس))/.test(message))
  ) {
    const shared = ctx.ops.sharedAccounts ?? [];
    const lines =
      shared.length > 0
        ? shared
            .slice(0, 10)
            .map((s) => {
              const breakdown = Object.entries(s.tasksByAm)
                .map(([name, count]) => `${name}: ${count}`)
                .join(" · ");
              return `- **${s.name}** — ${s.owners.join(" + ")} (${s.reason}, ${s.sharedProjectsCount} shared proj, ${s.openTasks} open${breakdown ? `, tasks: ${breakdown}` : ""})`;
            })
            .join("\n")
        : ar
          ? "- لا توجد حسابات أو مشاريع مشتركة بين مديري الحسابات حالياً."
          : "- No shared accounts or overlapping projects between Account Managers right now.";
    return {
      reply: ar
        ? `**الحسابات والمشاريع المشتركة (مديرو الحسابات يعملون معاً):**\n${lines}`
        : `**Shared Accounts & Projects (Both AMs Working Together — ${shared.length}):**\n${lines}`,
      actions: sanitizeAdminAiActions(
        [
          {
            label: ar ? "عرض الحسابات المشتركة" : "View Shared Accounts",
            href: "/admin/workspace?tab=who-works&am=shared",
            kind: "filter",
          },
          { label: ar ? "مساحات العمل" : "AM Workspaces", href: "/admin/workspace", kind: "navigate" },
        ],
        role,
      ),
      draft: null,
      drafts: [],
    };
  }

  // 6. Ops Tasks / Overdue / Pending Approval / Projects / Leads
  if (
    canOps &&
    ctx.ops &&
    (/\b(task|overdue|approval|project|lead|submission|client\s*portal)\b/i.test(q) ||
      /(مهام|متأخرة|مشاريع|عملاء|ليدز|بورتال|اعتماد مهام)/.test(message))
  ) {
    const o = ctx.ops;
    const overdueLines =
      o.overdueTasks.length > 0
        ? o.overdueTasks.slice(0, 6).map((t) => `- **${t.title}** (${t.assignee}) — due ${t.dueDate}`).join("\n")
        : ar
          ? "- لا توجد مهام متأخرة حالياً."
          : "- No overdue tasks right now.";
    const approvalLines =
      o.pendingApprovalTasks.length > 0
        ? o.pendingApprovalTasks.slice(0, 6).map((t) => `- **${t.title}** (${t.assignee} · ${t.project})`).join("\n")
        : ar
          ? "- لا توجد مهام بانتظار المراجعة."
          : "- No tasks awaiting approval.";
    const isOpsOnly = role === "ops_admin";
    const reply = isOpsOnly
      ? ar
        ? `**ملخص مساحة عملي (${ctx.todayCairoYmd}):**\n- حساباتي: **${o.workspaceAccountsTotal}** | مشاريعي النشطة: **${o.activeProjects.length}** من **${o.projectsTotal}**\n- مهامي المفتوحة: **${o.openTasks}** (${o.inProgressCount} قيد التنفيذ)\n\n**مهام بانتظار الاعتماد (${o.pendingApprovalTasks.length}):**\n${approvalLines}\n\n**مهام متأخرة (${o.overdueTasks.length}):**\n${overdueLines}`
        : `**My Workspace Snapshot (${ctx.todayCairoYmd}):**\n- My Accounts: **${o.workspaceAccountsTotal}** | My Active Projects: **${o.activeProjects.length}** / ${o.projectsTotal}\n- My Open Tasks: **${o.openTasks}** (${o.inProgressCount} in-progress)\n\n**Pending Approval (${o.pendingApprovalTasks.length}):**\n${approvalLines}\n\n**Overdue Tasks (${o.overdueTasks.length}):**\n${overdueLines}`
      : ar
        ? `**ملخص العمليات والمشاريع (${ctx.todayCairoYmd}):**\n- المشاريع النشطة: **${o.activeProjects.length}** من إجمالي **${o.projectsTotal}**\n- المهام المفتوحة: **${o.openTasks}** (${o.inProgressCount} قيد التنفيذ)\n- طلبات العملاء الجديدة: **${o.newSubmissionsCount}** | بورتالات العملاء: **${o.clientPortalsCount}**\n\n**مهام بانتظار الاعتماد (${o.pendingApprovalTasks.length}):**\n${approvalLines}\n\n**مهام متأخرة (${o.overdueTasks.length}):**\n${overdueLines}`
        : `**Operations & Client Delivery Snapshot (${ctx.todayCairoYmd}):**\n- Active Projects: **${o.activeProjects.length}** / ${o.projectsTotal}\n- Open Tasks: **${o.openTasks}** (${o.inProgressCount} in-progress)\n- New Client Submissions: **${o.newSubmissionsCount}** | Client Portals: **${o.clientPortalsCount}**\n\n**Pending Approval (${o.pendingApprovalTasks.length}):**\n${approvalLines}\n\n**Overdue Tasks (${o.overdueTasks.length}):**\n${overdueLines}`;
    return {
      reply,
      actions: sanitizeAdminAiActions(
        isOpsOnly
          ? [
              { label: ar ? "مهام بانتظار الاعتماد" : "My Task Approvals", href: "/admin/workspace?tab=tasks&status=pending-approval", kind: "filter" },
              { label: ar ? "مشاريعي" : "My Projects", href: "/admin/workspace?tab=projects", kind: "navigate" },
              { label: ar ? "حساباتي" : "My Accounts", href: "/admin/workspace?tab=accounts", kind: "navigate" },
            ]
          : [
              { label: ar ? "اعتماد المهام" : "Task Approvals", href: "/admin/tasks?status=pending-approval", kind: "filter" },
              { label: ar ? "المشاريع" : "Projects", href: "/admin/projects", kind: "navigate" },
              { label: ar ? "طلبات العملاء" : "New Leads", href: "/admin/submissions?status=new", kind: "filter" },
              { label: ar ? "بورتال العملاء" : "Client Portal", href: "/admin/client-portal", kind: "navigate" },
            ],
        role,
      ),
      draft: null,
      drafts: [],
    };
  }

  // 7. Default Executive Studio Briefing (role-scoped)
  const sections: string[] = [
    ar
      ? `**ملخص استوديو MFT المباشر — ${ctx.todayCairoYmd} (${ctx.cairoTimeLabel} القاهرة)**`
      : `**MFT Studio Live Briefing — ${ctx.todayCairoYmd} (${ctx.cairoTimeLabel} Cairo)**`,
  ];
  const defaultActions: AdminAiAction[] = [];

  if (ctx.hr) {
    const h = ctx.hr;
    sections.push(
      ar
        ? `- **الموارد البشرية والحضور:** ${h.liveOnlineWorkers.length} متصل الآن (${h.idleTodayWorkers.length} خامل)، ${h.lateTodayWorkers.length} متأخر اليوم، ${h.pendingExceptionsCount} استثناء معلق، ${h.pendingReimbursementsCount} مصاريف معلقة، ${h.pendingWorkersCount} موظف بانتظار التفعيل.`
        : `- **People & HR:** ${h.liveOnlineWorkers.length} active online (${h.idleTodayWorkers.length} idle), ${h.lateTodayWorkers.length} late today, ${h.pendingExceptionsCount} pending exceptions, ${h.pendingReimbursementsCount} pending reimbursements, ${h.pendingWorkersCount} pending workers.`,
    );
    defaultActions.push(
      { label: ar ? "لوحة HR" : "HR Dashboard", href: "/admin/hr" },
      { label: ar ? "الاستثناءات" : "Exceptions", href: "/admin/exceptions?status=pending", kind: "filter" },
    );
  }
  if (ctx.ops) {
    const o = ctx.ops;
    if (role === "ops_admin") {
      sections.push(
        ar
          ? `- **مساحة عملي:** ${o.workspaceAccountsTotal} حساب، ${o.activeProjects.length} مشروع نشط، ${o.openTasks} مهمة مفتوحة (${o.pendingApprovalTasks.length} بانتظار الاعتماد، ${o.overdueTasks.length} متأخرة).`
          : `- **My Workspace:** ${o.workspaceAccountsTotal} account(s), ${o.activeProjects.length} active project(s), ${o.openTasks} open task(s) (${o.pendingApprovalTasks.length} pending approval, ${o.overdueTasks.length} overdue).`,
      );
      defaultActions.push(
        { label: ar ? "مشاريعي" : "My Projects", href: "/admin/workspace?tab=projects" },
        { label: ar ? "مهام بانتظار الاعتماد" : "My Pending Approvals", href: "/admin/workspace?tab=tasks&status=pending-approval", kind: "filter" },
      );
    } else {
      sections.push(
        ar
          ? `- **العمليات والعملاء:** ${o.activeProjects.length} مشروع نشط، ${o.openTasks} مهمة مفتوحة (${o.pendingApprovalTasks.length} بانتظار الاعتماد، ${o.overdueTasks.length} متأخرة)، ${o.newSubmissionsCount} طلب عميل جديد، ${o.clientPortalsCount} بورتال عميل.`
          : `- **Operations & Clients:** ${o.activeProjects.length} active projects, ${o.openTasks} open tasks (${o.pendingApprovalTasks.length} pending approval, ${o.overdueTasks.length} overdue), ${o.newSubmissionsCount} new client leads, ${o.clientPortalsCount} client portals.`,
      );
      defaultActions.push(
        { label: ar ? "اعتماد المهام" : "Pending Approvals", href: "/admin/tasks?status=pending-approval", kind: "filter" },
        { label: ar ? "طلبات العملاء" : "Client Leads", href: "/admin/submissions?status=new", kind: "filter" },
      );
    }
  }
  sections.push(
    ar
      ? "\nيمكنك أن تسألني عن الحضور اليوم، المهام المتأخرة، قواعد لائحة HR-POL-2026، أو تطلب مني إنشاء مهمة أو عدة مهام دفعة واحدة."
      : "\nAsk me about today's attendance, overdue tasks, HR-POL-2026 rules, or prompt me to create a single task or multiple tasks at once.",
  );

  return {
    reply: sections.join("\n"),
    actions: sanitizeAdminAiActions(defaultActions, role),
    draft: null,
    drafts: [],
  };
}
