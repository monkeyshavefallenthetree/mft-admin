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

import {
  ACCOUNT_MANAGER_EMAILS,
  findNavItem,
  getAccountManagerProfile,
  isPathAllowedForRole,
  type AdminRole,
} from "@/lib/admin/nav";
import { addDaysToYmd } from "@/lib/admin/cairoTime";
import {
  bilingualFuzzyMatch,
  matchRoleKeywords,
  normalizeBilingualText,
  parseDateRangeFromText,
  scoreBilingualMatch,
  workerHasRequestedRole,
  type ParsedDateRange,
} from "@/lib/admin/bilingualMatch";
import { TASK_DEPARTMENTS } from "@/lib/admin/constants";
import type {
  AdminAiAction,
  AdminAiCreateTaskDraft,
  AdminAiDialect,
  AdminAiDraft,
  AdminAiHistoryTurn,
  AdminAiReportPeriod,
  AdminAiReportType,
} from "@/lib/admin/adminAiTypes";
import type {
  AdminAiWorkspaceContext,
  SafeWorkerRosterEntry,
} from "@/lib/server/adminAiContext";

const VALID_DEPARTMENTS = new Set<string>(TASK_DEPARTMENTS);
const VALID_TASK_PRIORITIES = new Set(["low", "medium", "high", "urgent"]);
const VALID_ALERT_PRIORITIES = new Set(["low", "medium", "high"]);
const VALID_TASK_STATUSES = new Set(["assigned", "in-progress", "edit", "pending-approval", "completed"]);
const VALID_PROJECT_STATUSES = new Set(["active", "on-hold", "completed"]);
const VALID_ACCOUNT_STATUSES = new Set(["active", "onboarding", "paused", "archived"]);
const VALID_ACCOUNT_PRIORITIES = new Set(["high", "normal", "low"]);
const VALID_REPORT_PERIODS = new Set<AdminAiReportPeriod>(["today", "week", "cycle", "month", "all"]);
const HR_REPORT_TYPES = new Set<AdminAiReportType>([
  "attendance",
  "payroll",
  "exceptions_reimbursements",
]);
const OPS_REPORT_TYPES = new Set<AdminAiReportType>(["projects_tasks", "am_workload"]);
const SUPER_ONLY_REPORT_TYPES = new Set<AdminAiReportType>([
  "executive_overview",
  "client_leads_portals",
]);
const VALID_REIMBURSEMENT_DECISIONS = new Set(["approve_quote", "approve_final", "reject"]);
const VALID_ADJUSTMENT_TYPES = new Set(["bonus", "deduction", "advance", "allowance"]);
const MAX_BATCH_DRAFTS = 8;

const DRAFT_ROLE_ALLOWLIST: Record<AdminAiDraft["type"], AdminRole[]> = {
  create_task: ["super_admin", "ops_admin"],
  update_task: ["super_admin", "ops_admin"],
  edit_task_details: ["super_admin", "ops_admin"],
  create_project: ["super_admin", "ops_admin"],
  create_workspace_account: ["super_admin", "ops_admin"],
  assign_project_am: ["super_admin"],
  review_exception: ["super_admin", "hr_admin"],
  review_reimbursement: ["super_admin", "hr_admin"],
  add_payroll_adjustment: ["super_admin", "hr_admin"],
  review_worker: ["super_admin", "hr_admin"],
  send_hr_alert: ["super_admin", "hr_admin", "ops_admin"],
  generate_report: ["super_admin", "hr_admin", "ops_admin"],
  client_reply_draft: ["super_admin", "ops_admin"],
  hr_notice_draft: ["super_admin", "hr_admin"],
};

export function isArabicText(text: string): boolean {
  return /[\u0600-\u06FF]/.test(text);
}

export function isEgyptianArabicText(text: string): boolean {
  if (!text) return false;
  return (
    /(عايز|عاوز|اعمللي|اعملي|اعملنا|طلعلي|طلع|شوفلي|وريني|قولي|ابعتلي|ابعت|اسند|ضيف|دلوقتي|معلش|بكرة|بكره|النهارده|النهاردة|مين|كام|ازاي|إزاي|علشان|عشان|شغلي|تاسكات|الاكونت|الأكونت|المرتبات|موافق|وافق|ارفض|اعتمد|الاتنين)/.test(
      text,
    ) ||
    /\b(e3mel|a3mel|3ayz|3ayez|talla3|shofli|bokra|naharda|meen|kam|ezay|kallef|eddi)\b/i.test(text)
  );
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
  if (
    clean === "update_task" ||
    clean === "update_task_status" ||
    clean === "approve_task" ||
    clean === "reject_task" ||
    clean === "reassign_task"
  ) {
    return "update_task";
  }
  if (clean === "create_project" || clean === "new_project" || clean === "add_project") {
    return "create_project";
  }
  if (
    clean === "create_workspace_account" ||
    clean === "create_account" ||
    clean === "new_account" ||
    clean === "add_account"
  ) {
    return "create_workspace_account";
  }
  if (
    clean === "assign_project_am" ||
    clean === "set_project_am" ||
    clean === "assign_am" ||
    clean === "assign_project_manager"
  ) {
    return "assign_project_am";
  }
  if (
    clean === "review_exception" ||
    clean === "approve_exception" ||
    clean === "reject_exception"
  ) {
    return "review_exception";
  }
  if (
    clean === "review_worker" ||
    clean === "approve_worker" ||
    clean === "reject_worker"
  ) {
    return "review_worker";
  }
  if (
    clean === "send_hr_alert" ||
    clean === "send_team_alert" ||
    clean === "hr_alert" ||
    clean === "team_alert" ||
    clean === "alert"
  ) {
    return "send_hr_alert";
  }
  if (
    clean === "generate_report" ||
    clean === "report" ||
    clean === "create_report" ||
    clean === "export_report"
  ) {
    return "generate_report";
  }
  if (clean === "client_reply_draft" || clean === "client_reply") {
    return "client_reply_draft";
  }
  if (clean === "hr_notice_draft" || clean === "hr_notice") {
    return "hr_notice_draft";
  }
  if (
    clean === "review_reimbursement" ||
    clean === "approve_reimbursement" ||
    clean === "reject_reimbursement" ||
    clean === "reimbursement_review"
  ) {
    return "review_reimbursement";
  }
  if (
    clean === "edit_task_details" ||
    clean === "edit_task" ||
    clean === "add_sherif_edit" ||
    clean === "task_comment" ||
    clean === "update_task_details"
  ) {
    return "edit_task_details";
  }
  if (
    clean === "add_payroll_adjustment" ||
    clean === "payroll_adjustment" ||
    clean === "add_bonus" ||
    clean === "add_deduction" ||
    clean === "bonus" ||
    clean === "deduction"
  ) {
    return "add_payroll_adjustment";
  }
  return null;
}

function resolveAmEmailsFromRaw(raw: unknown): string[] {
  const tokens: string[] = Array.isArray(raw)
    ? raw.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
    : typeof raw === "string" && raw.trim()
      ? raw.split(/[,،+&/]+|\band\b/i).map((x) => x.trim()).filter(Boolean)
      : [];

  const validAmEmails = new Set<string>(ACCOUNT_MANAGER_EMAILS.map((e) => e.toLowerCase()));
  const out: string[] = [];
  const add = (email: string) => {
    const clean = email.trim().toLowerCase();
    if (clean && !out.includes(clean)) out.push(clean);
  };

  for (const tok of tokens) {
    const lower = tok.trim().toLowerCase();
    if (!lower) continue;
    if (/\b(both|all)\b/.test(lower) || /(الاتنين|الاثنين|كلاهما|سوا)/.test(tok)) {
      for (const em of ACCOUNT_MANAGER_EMAILS) add(em);
    }
    if (validAmEmails.has(lower)) {
      add(lower);
    }
    if (/\bdoaa\b|doaa@mft\.com/.test(lower) || /دعاء/.test(tok)) {
      add("doaa@mft.com");
    }
    if (/\bgloria\b|gloria@mft\.com/.test(lower) || /(جلوريا|غلوريا)/.test(tok)) {
      add("gloria@mft.com");
    }
    for (const em of ACCOUNT_MANAGER_EMAILS) {
      const prof = getAccountManagerProfile(em);
      if (prof.name.toLowerCase() === lower || em.split("@")[0] === lower) {
        add(em);
      }
    }
  }
  return out;
}

function normalizeReportType(raw: unknown, fallbackText = ""): AdminAiReportType | null {
  const clean = typeof raw === "string" ? raw.trim().toLowerCase().replace(/[\s-]+/g, "_") : "";
  if (clean === "attendance" || clean === "shifts" || clean === "work_sessions") return "attendance";
  if (clean === "payroll" || clean === "salaries" || clean === "salary" || clean === "hr_pol_2026") {
    return "payroll";
  }
  if (
    clean === "exceptions_reimbursements" ||
    clean === "exceptions" ||
    clean === "reimbursements" ||
    clean === "overtime" ||
    clean === "leaves"
  ) {
    return "exceptions_reimbursements";
  }
  if (
    clean === "projects_tasks" ||
    clean === "projects" ||
    clean === "tasks" ||
    clean === "delivery"
  ) {
    return "projects_tasks";
  }
  if (
    clean === "am_workload" ||
    clean === "workload" ||
    clean === "account_managers" ||
    clean === "who_assigned"
  ) {
    return "am_workload";
  }

  if (
    clean === "executive_overview" ||
    clean === "executive" ||
    clean === "comprehensive" ||
    clean === "combined"
  ) {
    return "executive_overview";
  }
  if (clean === "worker_scorecard" || clean === "scorecard" || clean === "employee_scorecard") {
    return "worker_scorecard";
  }
  if (
    clean === "client_leads_portals" ||
    clean === "leads_portals" ||
    clean === "client_portals" ||
    clean === "leads" ||
    clean === "submissions"
  ) {
    return "client_leads_portals";
  }

  const probe = `${clean} ${fallbackText}`.toLowerCase();
  if (
    /\b(executive\s*(?:overview|summary|report)|comprehensive\s*report|full\s*company\s*report|combined\s*report|scorecard\s+and)\b/i.test(
      probe,
    ) ||
    /(تقرير\s*(?:شامل|تنفيذي|متكامل|عام)|ملخص\s*تنفيذي|كل\s*حاجة)/.test(fallbackText)
  ) {
    return "executive_overview";
  }
  if (
    /\b(scorecard|worker\s+(?:scorecard|report|performance)|employee\s+(?:report|evaluation))\b/i.test(
      probe,
    ) ||
    /(تقييم\s*موظف|تقرير\s*(?:موظف|أداء)|ملف\s*أداء)/.test(fallbackText)
  ) {
    return "worker_scorecard";
  }
  if (
    /\b(leads?\s*report|submissions?\s*report|client\s*portals?\s*report)\b/i.test(probe) ||
    /(تقرير\s*(?:الليدز|طلبات\s*العملاء|البورتال|بورتال\s*العملاء))/.test(fallbackText)
  ) {
    return "client_leads_portals";
  }
  if (/\b(payroll|salary|salaries|deduction|paycheck)\b/i.test(probe) || /(مرتب|مرتبات|رواتب|كشف المرتبات|الخصومات)/.test(fallbackText)) {
    return "payroll";
  }
  if (/\b(exception|reimbursement|expense|overtime|leave)\b/i.test(probe) || /(استثناء|استثناءات|مصاريف|عهدة|اوفرتايم|أوفرتايم|إجازات|اجازات|أذونات|اذونات)/.test(fallbackText)) {
    return "exceptions_reimbursements";
  }
  if (
    /\b(attendance|clock[\s-]*in|sessions?|late|hours|hr)\b/i.test(probe) ||
    /(حضور|انصراف|غياب|تأخير|شيفت|شيفتات|جلسات|موارد\s*بشرية|ك\s*hr|كـ\s*hr|التزام)/.test(fallbackText)
  ) {
    return "attendance";
  }
  if (/\b(workload|account\s*manager|who\s*assigned|am\s*report|shared\s*accounts?)\b/i.test(probe) || /(اكونت\s*مانجر|أكونت\s*مانجر|مدير.*حساب|مين\s*(شغال|عمل|كلف)|حجم\s*الشغل|توزيع\s*الشغل)/.test(fallbackText)) {
    return "am_workload";
  }
  if (/\b(project|task|delivery|workspace|overdue|studio)\b/i.test(probe) || /(مشاريع|مشروع|مهام|تاسك|تاسكات|شغل|مساحة\s*العمل)/.test(fallbackText)) {
    return "projects_tasks";
  }
  return null;
}

function normalizeReportPeriod(raw: unknown, fallbackText = ""): AdminAiReportPeriod {
  const clean = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (VALID_REPORT_PERIODS.has(clean as AdminAiReportPeriod)) {
    return clean as AdminAiReportPeriod;
  }
  const probe = `${clean} ${fallbackText}`.toLowerCase();
  if (/\b(today|daily)\b/i.test(probe) || /(النهارده|النهاردة|اليوم|يومي)/.test(fallbackText)) {
    return "today";
  }
  if (/\b(week|weekly|7\s*days?)\b/i.test(probe) || /(اسبوع|أسبوع|اسبوعي|أسبوعي)/.test(fallbackText)) {
    return "week";
  }
  if (/\b(month|monthly)\b/i.test(probe) || /(شهر|شهري)/.test(fallbackText)) {
    return "month";
  }
  if (/\b(all|full|everything)\b/i.test(probe) || /(كامل|شامل|الكل)/.test(fallbackText)) {
    return "all";
  }
  return "cycle";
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
  for (const w of ctx?.toolStore?.approvedRoster ?? []) byId.set(w.id, w);
  for (const w of ctx?.ops?.approvedWorkerRoster ?? []) {
    if (!byId.has(w.id)) byId.set(w.id, w);
  }
  for (const w of ctx?.hr?.approvedWorkerRoster ?? []) {
    if (!byId.has(w.id)) byId.set(w.id, w);
  }
  return Array.from(byId.values());
}

function resolveWorkerMatchesFromRaw(
  raw: unknown,
  roster: SafeWorkerRosterEntry[],
  hasLoadedContext = false,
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
    if (/^(?:unassigned|none|null|n\/a|no assignee)$/i.test(clean)) continue;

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
      // Strictly block guessed slug tokens (e.g. "mohamed-fouad") whenever workspace context was loaded
      if (!hasLoadedContext && !seen.has(clean)) {
        seen.add(clean);
        ids.push(clean);
      }
      continue;
    }

    // 1. Exact full name, email prefix, or unique first name (Latin)
    const lower = clean.toLowerCase();
    const firstNameCounts = new Map<string, number>();
    for (const w of roster) {
      const first = w.name.toLowerCase().split(/\s+/)[0] ?? "";
      if (first) firstNameCounts.set(first, (firstNameCounts.get(first) ?? 0) + 1);
    }

    let matched =
      roster.find((w) => w.name.toLowerCase() === lower) ??
      roster.find((w) => w.emailPrefix && w.emailPrefix.toLowerCase() === lower) ??
      roster.find((w) => {
        const first = w.name.toLowerCase().split(/\s+/)[0] ?? "";
        return (firstNameCounts.get(first) ?? 0) === 1 && first.length >= 3 && first === lower;
      }) ??
      roster.find(
        (w) =>
          lower.length >= 3 &&
          (w.name.toLowerCase().includes(lower) ||
            (w.emailPrefix && w.emailPrefix.toLowerCase().includes(lower))),
      );

    // 2. Bilingual Arabic <-> English phonetic match
    if (!matched) {
      let bestScore = 0;
      for (const w of roster) {
        const score = scoreBilingualMatch(`${w.name} ${w.emailPrefix ?? ""}`, clean);
        if (score > bestScore && score >= 50) {
          bestScore = score;
          matched = w;
        }
      }
    }

    // 3. Role/specialty fallback (e.g. "Media Buyer", "الميديا باير")
    if (!matched) {
      const requestedRoles = matchRoleKeywords(clean);
      if (requestedRoles.length > 0) {
        matched = roster.find((w) => workerHasRequestedRole(w, requestedRoles));
      }
    }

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

  const firstNameCounts = new Map<string, number>();
  for (const w of roster) {
    const first = w.name.toLowerCase().split(/\s+/)[0] ?? "";
    if (first) firstNameCounts.set(first, (firstNameCounts.get(first) ?? 0) + 1);
  }

  // Pass 1: Explicit name match (Latin or Arabic phonetic), preventing ambiguous first-name collisions like "Mohamed"
  const normText = normalizeBilingualText(text);
  const words = normText.split(" ").filter(Boolean);
  const ngrams: string[] = [];
  for (let i = 0; i < words.length; i += 1) {
    ngrams.push(words[i]);
    if (i + 1 < words.length) ngrams.push(`${words[i]} ${words[i + 1]}`);
  }

  for (const w of roster) {
    const fullLower = w.name.toLowerCase();
    const parts = fullLower.split(/\s+/).filter(Boolean);
    const firstLower = parts[0] ?? "";
    const lastLower = parts.length > 1 ? parts[parts.length - 1] : "";
    const emailPref = (w.emailPrefix || "").toLowerCase();
    const isUniqueFirst = (firstNameCounts.get(firstLower) ?? 0) === 1;

    const latinMatched =
      (fullLower.length >= 3 && containsToken(lower, fullLower)) ||
      (emailPref.length >= 3 && containsToken(lower, emailPref)) ||
      (lastLower.length >= 4 && containsToken(lower, lastLower)) ||
      (isUniqueFirst && firstLower.length >= 3 && containsToken(lower, firstLower));

    let bilingualMatched = false;
    if (!latinMatched) {
      if (parts.length >= 2 && bilingualFuzzyMatch(text, w.name)) {
        bilingualMatched = true;
      } else if (lastLower.length >= 4 && ngrams.some((g) => scoreBilingualMatch(lastLower, g) >= 50)) {
        bilingualMatched = true;
      } else if (isUniqueFirst && firstLower.length >= 3 && ngrams.some((g) => scoreBilingualMatch(firstLower, g) >= 50)) {
        bilingualMatched = true;
      }
    }

    if ((latinMatched || bilingualMatched) && !seen.has(w.id)) {
      seen.add(w.id);
      ids.push(w.id);
      names.push(w.name);
    }
  }

  // Pass 2: Role / specialty fallback when user specifies job role instead of person name (e.g. "Media Buyer" / "الميديا باير")
  if (ids.length === 0) {
    const requestedRoles = matchRoleKeywords(text);
    if (requestedRoles.length > 0) {
      for (const req of requestedRoles) {
        const specWorker = roster.find((w) => workerHasRequestedRole(w, [req]));
        if (specWorker && !seen.has(specWorker.id)) {
          seen.add(specWorker.id);
          ids.push(specWorker.id);
          names.push(specWorker.name);
        }
      }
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
  const byIdMap = new Map<string, { id: string; name: string; client: string; accountId?: string }>();
  for (const p of ctx?.ops?.activeProjects ?? []) {
    byIdMap.set(p.id, p);
  }
  for (const p of ctx?.toolStore?.projects ?? []) {
    if (!byIdMap.has(p.id)) {
      byIdMap.set(p.id, {
        id: p.id,
        name: p.name,
        client: p.clientName,
        accountId: p.accountIds[0],
      });
    }
  }
  const projects = Array.from(byIdMap.values());
  if (projects.length === 0) return null;

  const isPlaceholder = (v: string) => /^(?:no project|none|null|general|n\/a)$/i.test(v.trim());

  if (rawId && !isPlaceholder(rawId)) {
    const byId = projects.find((p) => p.id === rawId);
    if (byId) return { id: byId.id, name: byId.name, accountId: byId.accountId };
  }

  const nameClean = rawName && !isPlaceholder(rawName) ? rawName.trim().toLowerCase() : "";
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
    // Bilingual phonetic fallback on rawName (e.g. "موني ميكرز" -> "Money Makers")
    let bestScore = 0;
    let bestProj: (typeof projects)[number] | null = null;
    for (const p of projects) {
      const sc = Math.max(
        scoreBilingualMatch(p.name, nameClean),
        p.client && p.client !== "—" ? scoreBilingualMatch(p.client, nameClean) : 0,
      );
      if (sc > bestScore && sc >= 55) {
        bestScore = sc;
        bestProj = p;
      }
    }
    if (bestProj) return { id: bestProj.id, name: bestProj.name, accountId: bestProj.accountId };
  }

  if (probeText) {
    const lower = probeText.toLowerCase();
    // 1. Exact full project name match (longest name first so "ARC Launch Q4" beats "ARC")
    const sorted = [...projects].sort((a, b) => b.name.length - a.name.length);
    for (const p of sorted) {
      if (p.name.length >= 2 && containsToken(lower, p.name.toLowerCase())) {
        return { id: p.id, name: p.name, accountId: p.accountId };
      }
    }
    // 2. Client name match if unambiguous
    for (const p of sorted) {
      if (p.client && p.client !== "—" && p.client.length >= 3 && containsToken(lower, p.client.toLowerCase())) {
        return { id: p.id, name: p.name, accountId: p.accountId };
      }
    }
    // 3. Bilingual phonetic phrase matching across n-grams (handles Arabic "الموني ميكرز", "بصلتي", "سيلك ميدو")
    const normProbe = normalizeBilingualText(probeText);
    const words = normProbe.split(" ").filter(Boolean);
    const candidates: string[] = [normProbe];
    for (let i = 0; i < words.length; i += 1) {
      if (words[i].length >= 4) candidates.push(words[i]);
      if (i + 1 < words.length) candidates.push(`${words[i]} ${words[i + 1]}`);
      if (i + 2 < words.length) candidates.push(`${words[i]} ${words[i + 1]} ${words[i + 2]}`);
    }
    let bestScore = 0;
    let bestProj: (typeof projects)[number] | null = null;
    for (const p of sorted) {
      for (const cand of candidates) {
        const sc = Math.max(
          scoreBilingualMatch(p.name, cand),
          p.client && p.client !== "—" ? scoreBilingualMatch(p.client, cand) : 0,
        );
        if (sc > bestScore && sc >= 55) {
          bestScore = sc;
          bestProj = p;
        }
      }
    }
    if (bestProj) {
      return { id: bestProj.id, name: bestProj.name, accountId: bestProj.accountId };
    }
    // 4. Distinctive Latin project token match (e.g. "ARC" for "ARC Launch")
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

export interface ConversationContextCarryover {
  currentDateRange: ParsedDateRange | null;
  inheritedDateRange: ParsedDateRange | null;
  isFollowUp: boolean;
  wasReportConversation: boolean;
}

/**
 * Resolves inherited date-range & report continuity from recent chat history turns
 * so short follow-ups (e.g. "طب ك hr و حضور", "what about payroll?", "نفس الفترة كـ HR")
 * seamlessly retain the active period instead of resetting to today.
 */
export function resolveConversationContextCarryover(
  message: string,
  history: AdminAiHistoryTurn[] | undefined,
  todayCairoYmd: string,
): ConversationContextCarryover {
  const currentDateRange = todayCairoYmd
    ? parseDateRangeFromText(message, todayCairoYmd)
    : null;
  const trimmed = message.trim();
  const q = trimmed.toLowerCase();

  const recentTurns = Array.isArray(history) ? history.slice(-6) : [];
  let inheritedDateRange: ParsedDateRange | null = null;
  if (todayCairoYmd) {
    for (let i = recentTurns.length - 1; i >= 0; i -= 1) {
      const turnText = recentTurns[i]?.content ?? "";
      const found = parseDateRangeFromText(turnText, todayCairoYmd);
      if (found) {
        inheritedDateRange = found;
        break;
      }
    }
  }

  const wasReportConversation = recentTurns.some((t) =>
    /(report|ريبورت|تقرير|live\s*report|\d{4}-\d{2}-\d{2}\s*[→\-to]+\s*\d{4}-\d{2}-\d{2})/i.test(
      t.content || "",
    ),
  );

  const hasExplicitFollowUpCue =
    /^(?:طب|طيب|وبالنسبة|بالنسبة|وكمان|كمان|نفس\s*الفترة|عليها|عنها|وماذا|what\s+about|how\s+about|and\s+(?:for|what|how)|same\s+period|now\s+for)\b/i.test(
      q,
    ) ||
    /(?:نفس\s*الفترة|نفس\s*المدة|نفس\s*التاريخ|same\s+period|same\s+dates|كـ?\s*hr|وحضور|والحضور|والمرتبات)/i.test(
      trimmed,
    );

  const shortDomainSwitch =
    trimmed.length <= 75 &&
    normalizeReportType("", trimmed) !== null &&
    !currentDateRange &&
    recentTurns.length > 0;

  return {
    currentDateRange,
    inheritedDateRange,
    isFollowUp: hasExplicitFollowUpCue || shortDomainSwitch,
    wasReportConversation,
  };
}

/**
 * Strictly validates a proposed confirmed-action draft against the caller's role & schema,
 * tolerating common LLM field aliases while enforcing strict `ops_admin` project/account ownership.
 */
export function sanitizeAdminAiDraft(
  rawDraft: unknown,
  role: AdminRole,
  ctx?: AdminAiWorkspaceContext,
  fallbackPromptText?: string,
  history?: AdminAiHistoryTurn[],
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
    const priority = normalizeTaskPriority(rec.priority ?? rec.urgency, `${title} ${description}`);

    const rawDue = rec.dueDate ?? rec.due ?? rec.deadline ?? rec.due_date;
    const dueDate =
      typeof rawDue === "string" && rawDue.trim()
        ? parseCairoDueDateFromText(rawDue, ctx?.todayCairoYmd ?? "")
        : undefined;

    const rawWorkers =
      rec.workerIds ?? rec.assignedTo ?? rec.assignees ?? rec.assignee ?? rec.workers ?? rec.worker;
    let resolvedWorkers = resolveWorkerMatchesFromRaw(rawWorkers, roster, Boolean(ctx));
    if (resolvedWorkers.ids.length === 0 && fallbackPromptText && roster.length > 0) {
      resolvedWorkers = matchWorkersInText(`${fallbackPromptText} ${title} ${description}`, roster);
    }

    let department = normalizeDepartment(rec.department ?? rec.team, `${title} ${description}`);
    if (department === "general" && resolvedWorkers.ids.length > 0) {
      const primary = roster.find((w) => w.id === resolvedWorkers.ids[0]);
      if (primary?.department) {
        department = normalizeDepartment(primary.department, "");
      }
    }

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

    // Resolve project against loaded context (with bilingual Arabic/English probe fallback).
    const probeText = [fallbackPromptText, title, description].filter(Boolean).join(" ");
    const matchedProject = matchProjectInContext(rawProjectId, rawProjectName, probeText, ctx);
    const cleanRawProjName =
      rawProjectName && !/^(?:no project|none|null|general|n\/a)$/i.test(rawProjectName)
        ? rawProjectName
        : undefined;
    const projectId =
      role === "ops_admin"
        ? matchedProject?.id
        : matchedProject?.id ?? (ctx?.ops ? undefined : rawProjectId);
    const projectName =
      role === "ops_admin"
        ? matchedProject?.name
        : matchedProject?.name ?? cleanRawProjName;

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
      probeText,
      matchedProject?.accountId,
      ctx,
    );
    const cleanRawAccName =
      rawAccountName && !/^(?:no account|none|null|n\/a)$/i.test(rawAccountName)
        ? rawAccountName
        : undefined;
    const accountId =
      role === "ops_admin"
        ? matchedAccount?.id
        : matchedAccount?.id ?? (ctx?.ops ? undefined : rawAccountId);
    const accountName =
      role === "ops_admin"
        ? matchedAccount?.name
        : matchedAccount?.name ?? cleanRawAccName;

    const subtasks = sanitizeSubtaskStrings(rec.subtasks ?? rec.checklist ?? rec.steps);
    const rawBrief = Array.isArray(rec.briefItems) ? rec.briefItems : [];
    const briefItems = rawBrief
      .map((item) => {
        if (typeof item === "string") {
          const t = item.trim().slice(0, 140);
          return t ? { title: t } : null;
        }
        if (item && typeof item === "object") {
          const obj = item as Record<string, unknown>;
          const t = typeof obj.title === "string" ? obj.title.trim().slice(0, 140) : "";
          if (!t) return null;
          const desc = typeof obj.description === "string" ? obj.description.trim().slice(0, 300) : "";
          const rawLink = typeof obj.link === "string" ? obj.link.trim() : "";
          let safeLink: string | undefined;
          if (rawLink) {
            try {
              const u = new URL(rawLink);
              const host = u.hostname.toLowerCase();
              const isHallucinatedDomain =
                host === "example.com" ||
                host.endsWith(".example.com") ||
                host.includes("placeholder") ||
                rawLink.includes("your-link");
              if ((u.protocol === "http:" || u.protocol === "https:") && !isHallucinatedDomain) {
                safeLink = u.toString();
              }
            } catch {
              /* ignore invalid URL */
            }
          }
          return {
            title: t,
            ...(safeLink ? { link: safeLink } : {}),
            ...(desc ? { description: desc } : {}),
          };
        }
        return null;
      })
      .filter((x): x is { title: string; link?: string; description?: string } => x !== null)
      .slice(0, 10);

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
      ...(briefItems.length > 0 ? { briefItems } : {}),
      ...(subtasks ? { subtasks } : {}),
    };
  }

  if (type === "update_task") {
    const rawTypeAlias = typeof rec.type === "string" ? rec.type.trim().toLowerCase() : "";
    const rawAction = typeof rec.action === "string" ? rec.action.trim().toLowerCase() : "";
    let action: "status" | "approve" | "reject" | "reassign" = "status";
    if (rawAction === "approve" || rawTypeAlias === "approve_task") action = "approve";
    else if (rawAction === "reject" || rawTypeAlias === "reject_task") action = "reject";
    else if (rawAction === "reassign" || rawTypeAlias === "reassign_task") action = "reassign";
    else if (rawAction === "status") action = "status";

    const statusRaw = typeof rec.status === "string" ? rec.status.trim().toLowerCase() : "";

    // STRICT SHERIF-ONLY COMPLETION LOCK: Only `super_admin` (Sherif) can approve or mark a task completed!
    if (role !== "super_admin" && (action === "approve" || statusRaw === "completed")) {
      return null;
    }

    const knownTasks = [
      ...(ctx?.ops?.pendingApprovalTasks ?? []).map((t) => ({ id: t.id, title: t.title })),
      ...(ctx?.ops?.overdueTasks ?? []).map((t) => ({ id: t.id, title: t.title })),
      ...(ctx?.ops?.openTasksList ?? []).map((t) => ({ id: t.id, title: t.title })),
    ];
    const byTaskId = new Map(knownTasks.map((t) => [t.id, t]));
    const rawTaskId = typeof (rec.taskId ?? rec.id) === "string" ? String(rec.taskId ?? rec.id).trim() : "";
    const rawTaskTitle = typeof (rec.taskTitle ?? rec.title) === "string" ? String(rec.taskTitle ?? rec.title).trim() : "";

    let matchedTask = rawTaskId ? byTaskId.get(rawTaskId) ?? null : null;
    if (!matchedTask && rawTaskTitle) {
      const lowerTitle = rawTaskTitle.toLowerCase();
      matchedTask =
        knownTasks.find((t) => t.title.toLowerCase() === lowerTitle) ??
        knownTasks.find(
          (t) =>
            lowerTitle.length >= 3 &&
            (t.title.toLowerCase().includes(lowerTitle) || lowerTitle.includes(t.title.toLowerCase())),
        ) ??
        null;
    }

    // For ops_admin, MUST resolve to an owned/scoped task in ctx.ops (blocks foreign task mutation!)
    if (role === "ops_admin" && !matchedTask) return null;
    const taskId = matchedTask?.id ?? (ctx?.ops ? "" : rawTaskId);
    if (!taskId) return null;

    const status =
      action === "approve"
        ? "completed"
        : action === "reject"
          ? "edit"
          : VALID_TASK_STATUSES.has(statusRaw)
            ? (statusRaw as "assigned" | "in-progress" | "edit" | "pending-approval" | "completed")
            : undefined;

    const resolvedWorkers = resolveWorkerMatchesFromRaw(
      rec.assignedTo ?? rec.workerIds ?? rec.assignees,
      roster,
    );
    if (action === "reassign" && resolvedWorkers.ids.length === 0) return null;

    const rejectionReason =
      typeof (rec.rejectionReason ?? rec.reason ?? rec.note) === "string"
        ? String(rec.rejectionReason ?? rec.reason ?? rec.note).trim().slice(0, 400)
        : undefined;

    return {
      type: "update_task",
      action,
      taskId,
      taskTitle: matchedTask?.title ?? (rawTaskTitle || undefined),
      ...(status ? { status } : {}),
      ...(resolvedWorkers.ids.length > 0
        ? { assignedTo: resolvedWorkers.ids, assignedWorkerNames: resolvedWorkers.names }
        : {}),
      ...(rejectionReason ? { rejectionReason } : {}),
    };
  }

  if (type === "create_project") {
    const rawName = rec.name ?? rec.projectName ?? rec.title;
    const name = typeof rawName === "string" ? rawName.trim().slice(0, 120) : "";
    if (!name) return null;
    const clientName =
      typeof (rec.clientName ?? rec.client) === "string" && String(rec.clientName ?? rec.client).trim()
        ? String(rec.clientName ?? rec.client).trim().slice(0, 100)
        : undefined;
    const description =
      typeof (rec.description ?? rec.notes) === "string"
        ? String(rec.description ?? rec.notes).trim().slice(0, 800)
        : "";
    const rawStatus = typeof rec.status === "string" ? rec.status.trim().toLowerCase() : "active";
    const status = (VALID_PROJECT_STATUSES.has(rawStatus) ? rawStatus : "active") as
      | "active"
      | "on-hold"
      | "completed";

    const rawAccountId =
      typeof rec.accountId === "string" && rec.accountId.trim() ? rec.accountId.trim().slice(0, 80) : undefined;
    const rawAccountName =
      typeof (rec.accountName ?? rec.account ?? clientName) === "string"
        ? String(rec.accountName ?? rec.account ?? clientName).trim().slice(0, 100)
        : undefined;
    const matchedAccount = matchAccountInContext(rawAccountId, rawAccountName, "", undefined, ctx);

    const accountId =
      role === "ops_admin"
        ? matchedAccount?.id
        : matchedAccount?.id ?? (ctx?.ops ? undefined : rawAccountId);
    const accountName =
      role === "ops_admin"
        ? matchedAccount?.name
        : matchedAccount?.name ?? rawAccountName;

    const accountManagerEmails =
      role === "ops_admin"
        ? ctx?.actorEmail
          ? [ctx.actorEmail]
          : undefined
        : resolveAmEmailsFromRaw(rec.accountManagerEmails ?? rec.accountManagerEmail ?? rec.accountManager);

    return {
      type: "create_project",
      name,
      ...(clientName ? { clientName } : {}),
      ...(description ? { description } : {}),
      status,
      ...(accountId ? { accountId } : {}),
      ...(accountName ? { accountName } : {}),
      ...(accountManagerEmails && accountManagerEmails.length > 0 ? { accountManagerEmails } : {}),
    };
  }

  if (type === "create_workspace_account") {
    const rawName = rec.name ?? rec.accountName ?? rec.clientName ?? rec.title;
    const name = typeof rawName === "string" ? rawName.trim().slice(0, 120) : "";
    if (!name) return null;
    const industry =
      typeof rec.industry === "string" && rec.industry.trim()
        ? rec.industry.trim().slice(0, 80)
        : undefined;
    const rawStatus = typeof rec.status === "string" ? rec.status.trim().toLowerCase() : "active";
    const status = (VALID_ACCOUNT_STATUSES.has(rawStatus) ? rawStatus : "active") as
      | "active"
      | "onboarding"
      | "paused"
      | "archived";
    const rawPrio = typeof rec.priority === "string" ? rec.priority.trim().toLowerCase() : "normal";
    const priority = (VALID_ACCOUNT_PRIORITIES.has(rawPrio) ? rawPrio : "normal") as
      | "high"
      | "normal"
      | "low";
    const notes =
      typeof (rec.notes ?? rec.description) === "string" && String(rec.notes ?? rec.description).trim()
        ? String(rec.notes ?? rec.description).trim().slice(0, 600)
        : undefined;
    const services = Array.isArray(rec.services)
      ? rec.services
          .filter((x): x is string => typeof x === "string" && x.trim().length > 0)
          .map((x) => x.trim().slice(0, 40))
          .slice(0, 8)
      : undefined;

    // ops_admin strictly locked to own ownerEmail (never creates an account under another AM!)
    const resolvedOwners = resolveAmEmailsFromRaw(rec.ownerEmail ?? rec.ownerName ?? rec.accountManager);
    const ownerEmail =
      role === "ops_admin"
        ? ctx?.actorEmail || undefined
        : resolvedOwners[0] ?? (typeof rec.ownerEmail === "string" ? rec.ownerEmail.trim().toLowerCase() || undefined : undefined);

    return {
      type: "create_workspace_account",
      name,
      ...(industry ? { industry } : {}),
      status,
      priority,
      ...(ownerEmail ? { ownerEmail } : {}),
      ...(notes ? { notes } : {}),
      ...(services && services.length > 0 ? { services } : {}),
    };
  }

  if (type === "assign_project_am") {
    // Super Admin ONLY (already checked via DRAFT_ROLE_ALLOWLIST)
    const rawProjectId = typeof (rec.projectId ?? rec.id) === "string" ? String(rec.projectId ?? rec.id).trim() : undefined;
    const rawProjectName = typeof (rec.projectName ?? rec.project ?? rec.name) === "string"
      ? String(rec.projectName ?? rec.project ?? rec.name).trim()
      : undefined;
    const matchedProject = matchProjectInContext(rawProjectId, rawProjectName, "", ctx);
    const projectId = matchedProject?.id ?? (ctx?.ops ? undefined : rawProjectId);
    if (!projectId) return null;

    const accountManagerEmails = resolveAmEmailsFromRaw(
      rec.accountManagerEmails ?? rec.accountManagerEmail ?? rec.accountManagers ?? rec.ams,
    );
    if (accountManagerEmails.length === 0) return null;

    return {
      type: "assign_project_am",
      projectId,
      projectName: matchedProject?.name ?? rawProjectName,
      accountManagerEmails,
    };
  }

  if (type === "review_exception") {
    const rawTypeAlias = typeof rec.type === "string" ? rec.type.trim().toLowerCase() : "";
    const rawDecision = typeof rec.decision === "string" ? rec.decision.trim().toLowerCase() : "";
    const decision: "approved" | "rejected" | null =
      rawDecision === "approved" || rawDecision === "approve" || rawTypeAlias === "approve_exception"
        ? "approved"
        : rawDecision === "rejected" || rawDecision === "reject" || rawTypeAlias === "reject_exception"
          ? "rejected"
          : null;
    if (!decision) return null;

    const pendingEx = ctx?.hr?.pendingExceptions ?? [];
    const rawExId = typeof (rec.exceptionId ?? rec.id) === "string" ? String(rec.exceptionId ?? rec.id).trim() : "";
    const rawWorkerName = typeof rec.workerName === "string" ? rec.workerName.trim() : "";
    const rawWorkerId = typeof rec.workerId === "string" ? rec.workerId.trim() : "";

    let matched = rawExId ? pendingEx.find((e) => e.id === rawExId) ?? null : null;
    if (!matched && rawWorkerName) {
      const lw = rawWorkerName.toLowerCase();
      matched = pendingEx.find((e) => e.workerName.toLowerCase().includes(lw)) ?? null;
    }

    const exceptionId = matched?.id ?? (ctx?.hr ? "" : rawExId);
    if (!exceptionId) return null;

    const targetWorkerId = matched?.workerId || rawWorkerId || undefined;
    // CRITICAL RBAC: hr_admin MUST NEVER self-approve or self-reject their own exception request!
    if (role === "hr_admin" && ctx?.actorUid && targetWorkerId && targetWorkerId === ctx.actorUid) {
      return null;
    }

    const reviewNote =
      typeof (rec.reviewNote ?? rec.note ?? rec.reason) === "string" &&
      String(rec.reviewNote ?? rec.note ?? rec.reason).trim()
        ? String(rec.reviewNote ?? rec.note ?? rec.reason).trim().slice(0, 400)
        : undefined;

    return {
      type: "review_exception",
      exceptionId,
      decision,
      ...(targetWorkerId ? { workerId: targetWorkerId } : {}),
      workerName: matched?.workerName ?? (rawWorkerName || undefined),
      exceptionType: matched?.type ?? (typeof rec.exceptionType === "string" ? rec.exceptionType.trim() : undefined),
      exceptionDate: matched?.date ?? (typeof rec.exceptionDate === "string" ? rec.exceptionDate.trim() : undefined),
      ...(reviewNote ? { reviewNote } : {}),
    };
  }

  if (type === "review_worker") {
    const rawTypeAlias = typeof rec.type === "string" ? rec.type.trim().toLowerCase() : "";
    const rawDecision = typeof rec.decision === "string" ? rec.decision.trim().toLowerCase() : "";
    const decision: "approved" | "rejected" | null =
      rawDecision === "approved" || rawDecision === "approve" || rawTypeAlias === "approve_worker"
        ? "approved"
        : rawDecision === "rejected" || rawDecision === "reject" || rawTypeAlias === "reject_worker"
          ? "rejected"
          : null;
    if (!decision) return null;

    const pendingWorkers = ctx?.hr?.pendingWorkers ?? [];
    const rawWorkerId = typeof (rec.workerId ?? rec.id) === "string" ? String(rec.workerId ?? rec.id).trim() : "";
    const rawWorkerName = typeof (rec.workerName ?? rec.name) === "string" ? String(rec.workerName ?? rec.name).trim() : "";

    let matched = rawWorkerId ? pendingWorkers.find((w) => w.id === rawWorkerId) ?? null : null;
    if (!matched && rawWorkerName) {
      const lw = rawWorkerName.toLowerCase();
      matched = pendingWorkers.find((w) => w.name.toLowerCase().includes(lw)) ?? null;
    }

    const workerId = matched?.id ?? (ctx?.hr ? "" : rawWorkerId);
    if (!workerId) return null;

    return {
      type: "review_worker",
      workerId,
      decision,
      workerName: matched?.name ?? (rawWorkerName || undefined),
      department: matched?.department ?? (typeof rec.department === "string" ? rec.department.trim() : undefined),
    };
  }

  if (type === "generate_report") {
    const reportType = normalizeReportType(rec.reportType ?? rec.kind ?? rec.category, String(rec.title ?? ""));
    if (!reportType) return null;
    // Strict report RBAC:
    if (SUPER_ONLY_REPORT_TYPES.has(reportType) && role !== "super_admin") return null;
    if (role === "ops_admin" && HR_REPORT_TYPES.has(reportType)) return null;
    if (role === "hr_admin" && OPS_REPORT_TYPES.has(reportType)) return null;

    let period = normalizeReportPeriod(rec.period ?? rec.range, `${String(rec.title ?? "")} ${fallbackPromptText ?? ""}`);
    const title =
      typeof rec.title === "string" && rec.title.trim()
        ? rec.title.trim().slice(0, 120)
        : undefined;
    let lastDays =
      typeof rec.lastDays === "number" && Number.isFinite(rec.lastDays) && rec.lastDays >= 1
        ? Math.min(365, Math.floor(rec.lastDays))
        : undefined;
    let startDate =
      typeof rec.startDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(rec.startDate.trim())
        ? rec.startDate.trim()
        : undefined;
    let endDate =
      typeof rec.endDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(rec.endDate.trim())
        ? rec.endDate.trim()
        : undefined;

    const explicitUserRange =
      ctx?.todayCairoYmd && fallbackPromptText
        ? parseDateRangeFromText(fallbackPromptText, ctx.todayCairoYmd)
        : null;
    if (explicitUserRange) {
      startDate = explicitUserRange.fromDate;
      endDate = explicitUserRange.toDate;
      lastDays = explicitUserRange.lastDays;
    } else if (!lastDays && !startDate && !endDate && ctx?.todayCairoYmd) {
      const parsedRange = parseDateRangeFromText(
        `${title ?? ""} ${fallbackPromptText ?? ""}`,
        ctx.todayCairoYmd,
      );
      if (parsedRange) {
        startDate = parsedRange.fromDate;
        endDate = parsedRange.toDate;
        if (parsedRange.lastDays) lastDays = parsedRange.lastDays;
      } else if (history && history.length > 0) {
        const carryover = resolveConversationContextCarryover(
          fallbackPromptText ?? "",
          history,
          ctx.todayCairoYmd,
        );
        if (carryover.inheritedDateRange && (carryover.isFollowUp || carryover.wasReportConversation)) {
          startDate = carryover.inheritedDateRange.fromDate;
          endDate = carryover.inheritedDateRange.toDate;
          if (carryover.inheritedDateRange.lastDays) {
            lastDays = carryover.inheritedDateRange.lastDays;
          }
        }
      }
    }
    if ((lastDays || startDate || endDate) && period === "all") {
      period = "cycle";
    }

    const rawAm = resolveAmEmailsFromRaw(rec.filterAmEmail ?? rec.amEmail ?? rec.accountManager)[0];
    const filterAmEmail =
      role === "ops_admin"
        ? ctx?.actorEmail || undefined
        : rawAm;

    const matchedProj =
      typeof rec.filterProjectId === "string" && rec.filterProjectId.trim()
        ? matchProjectInContext(rec.filterProjectId.trim(), undefined, "", ctx)
        : null;
    const filterProjectId =
      role === "ops_admin"
        ? matchedProj?.id
        : matchedProj?.id ?? (typeof rec.filterProjectId === "string" ? rec.filterProjectId.trim() || undefined : undefined);

    const matchedWorker = resolveWorkerMatchesFromRaw(rec.filterWorkerId ?? rec.workerId, roster, Boolean(ctx)).ids[0];
    const filterWorkerId =
      matchedWorker ?? (typeof rec.filterWorkerId === "string" ? rec.filterWorkerId.trim() || undefined : undefined);

    return {
      type: "generate_report",
      reportType,
      ...(title ? { title } : {}),
      period,
      ...(lastDays ? { lastDays } : {}),
      ...(startDate ? { startDate } : {}),
      ...(endDate ? { endDate } : {}),
      ...(filterAmEmail ? { filterAmEmail } : {}),
      ...(filterProjectId ? { filterProjectId } : {}),
      ...(filterWorkerId ? { filterWorkerId } : {}),
    };
  }

  if (type === "send_hr_alert") {
    const title = typeof rec.title === "string" ? rec.title.trim().slice(0, 120) : "";
    const message = typeof rec.message === "string" ? rec.message.trim().slice(0, 1000) : "";
    if (!title || !message) return null;
    const rawAlertType =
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

    // STRICT RBAC for ops_admin: NEVER allow org-wide/department HR broadcasts or penalty/urgent HR alerts!
    // ops_admin may ONLY send individual non-penalty team reminders to specific approved workers.
    if (role === "ops_admin") {
      if (recipient !== "individual" || !workerIds || workerIds.length === 0) return null;
      if (/(penalty|hr|urgent|warning|payroll|disciplinary|system_announcement)/i.test(rawAlertType)) {
        return null;
      }
      return {
        type: "send_hr_alert",
        title,
        message,
        alertType: "schedule",
        priority: priority === "high" ? "medium" : priority,
        recipient: "individual",
        workerIds,
      };
    }

    return {
      type: "send_hr_alert",
      title,
      message,
      alertType: rawAlertType,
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

  if (type === "review_reimbursement") {
    const allReimbs = ctx?.toolStore?.hrReimbursements ?? [];
    const rawId = typeof (rec.reimbursementId ?? rec.id) === "string" ? String(rec.reimbursementId ?? rec.id).trim() : "";
    const rawWorkerName = typeof (rec.workerName ?? rec.name) === "string" ? String(rec.workerName ?? rec.name).trim() : "";

    let matched = rawId ? allReimbs.find((r) => r.id === rawId) ?? null : null;
    if (!matched && rawWorkerName) {
      const lw = rawWorkerName.toLowerCase();
      matched =
        allReimbs.find(
          (r) =>
            (r.stage === "pre_approval" || r.stage === "review") &&
            r.workerName.toLowerCase().includes(lw),
        ) ??
        allReimbs.find((r) => r.workerName.toLowerCase().includes(lw)) ??
        null;
    }

    const reimbursementId = matched?.id ?? (ctx?.hr ? "" : rawId);
    if (!reimbursementId) return null;

    const targetWorkerId = matched?.workerId || (typeof rec.workerId === "string" ? rec.workerId.trim() : "") || undefined;
    if (role === "hr_admin" && ctx?.actorUid && targetWorkerId && targetWorkerId === ctx.actorUid) {
      return null;
    }

    const rawDecision = typeof rec.decision === "string" ? rec.decision.trim().toLowerCase() : "";
    let decision: "approve_quote" | "approve_final" | "reject";
    if (VALID_REIMBURSEMENT_DECISIONS.has(rawDecision)) {
      decision = rawDecision as "approve_quote" | "approve_final" | "reject";
    } else if (rawDecision === "reject" || rawDecision === "rejected") {
      decision = "reject";
    } else {
      decision = matched?.stage === "pre_approval" && matched?.type === "purchase" ? "approve_quote" : "approve_final";
    }

    const rawAmount = Number(rec.amount ?? matched?.invoiceAmount ?? matched?.amount);
    const amount = Number.isFinite(rawAmount) && rawAmount > 0 ? Math.round(rawAmount * 100) / 100 : undefined;
    const payoutMethod = rec.payoutMethod === "instant_transfer" ? "instant_transfer" : "payroll";
    const note = typeof (rec.note ?? rec.reviewNote ?? rec.reason) === "string"
      ? String(rec.note ?? rec.reviewNote ?? rec.reason).trim().slice(0, 400) || undefined
      : undefined;

    return {
      type: "review_reimbursement",
      reimbursementId,
      decision,
      ...(targetWorkerId ? { workerId: targetWorkerId } : {}),
      workerName: matched?.workerName ?? (rawWorkerName || undefined),
      reimbursementType: (matched?.type === "purchase" || rec.reimbursementType === "purchase") ? "purchase" : "outdoor",
      stage: matched?.stage ?? (typeof rec.stage === "string" ? rec.stage : undefined),
      ...(amount ? { amount } : {}),
      payoutMethod,
      purpose: matched?.purpose ?? (typeof rec.purpose === "string" ? rec.purpose.slice(0, 140) : undefined),
      ...(note ? { note } : {}),
    };
  }

  if (type === "edit_task_details") {
    const toolTasks = ctx?.toolStore?.tasks ?? [];
    const pool = [
      ...(ctx?.ops?.pendingApprovalTasks ?? []),
      ...(ctx?.ops?.openTasksList ?? []),
      ...(ctx?.ops?.overdueTasks ?? []),
    ];
    const rawTaskId = typeof (rec.taskId ?? rec.id) === "string" ? String(rec.taskId ?? rec.id).trim() : "";
    const rawTaskTitle = typeof (rec.taskTitle ?? rec.title) === "string" ? String(rec.taskTitle ?? rec.title).trim() : "";
    const matchedToolTask =
      (rawTaskId ? toolTasks.find((t) => t.id === rawTaskId) : undefined) ??
      (rawTaskTitle ? toolTasks.find((t) => t.title.toLowerCase().includes(rawTaskTitle.toLowerCase())) : undefined) ??
      null;
    const matchedPoolTask = matchedToolTask
      ? null
      : (rawTaskId ? pool.find((t) => t.id === rawTaskId) : undefined) ??
        (rawTaskTitle ? pool.find((t) => t.title.toLowerCase().includes(rawTaskTitle.toLowerCase())) : undefined) ??
        null;

    const taskId = matchedToolTask?.id ?? matchedPoolTask?.id ?? (ctx?.ops ? "" : rawTaskId);
    if (!taskId) return null;

    const dueDate =
      typeof rec.dueDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(rec.dueDate.trim())
        ? rec.dueDate.trim()
        : undefined;
    const prioRaw = typeof rec.priority === "string" ? rec.priority.trim().toLowerCase() : "";
    const priority = VALID_TASK_PRIORITIES.has(prioRaw)
      ? (prioRaw as "low" | "medium" | "high" | "urgent")
      : undefined;
    const description =
      typeof rec.description === "string" && rec.description.trim()
        ? rec.description.trim().slice(0, 1200)
        : undefined;
    const appendBriefItems = Array.isArray(rec.appendBriefItems)
      ? rec.appendBriefItems
          .filter((b): b is Record<string, unknown> => Boolean(b && typeof b === "object"))
          .map((b) => {
            const title = typeof b.title === "string" ? b.title.trim().slice(0, 120) : "";
            const link =
              typeof b.link === "string" && /^https?:\/\//i.test(b.link.trim())
                ? b.link.trim().slice(0, 500)
                : undefined;
            const desc = typeof b.description === "string" ? b.description.trim().slice(0, 300) : undefined;
            return title ? { title, ...(link ? { link } : {}), ...(desc ? { description: desc } : {}) } : null;
          })
          .filter((x): x is { title: string; link?: string; description?: string } => x !== null)
          .slice(0, 6)
      : undefined;
    const sherifEditNote =
      typeof (rec.sherifEditNote ?? rec.editNote) === "string" &&
      String(rec.sherifEditNote ?? rec.editNote).trim()
        ? String(rec.sherifEditNote ?? rec.editNote).trim().slice(0, 600)
        : undefined;
    const sherifEditFileName =
      typeof rec.sherifEditFileName === "string" && rec.sherifEditFileName.trim()
        ? rec.sherifEditFileName.trim().slice(0, 120)
        : undefined;
    const sherifEditFileLink =
      typeof rec.sherifEditFileLink === "string" && /^https?:\/\//i.test(rec.sherifEditFileLink.trim())
        ? rec.sherifEditFileLink.trim().slice(0, 500)
        : undefined;
    const comment =
      typeof rec.comment === "string" && rec.comment.trim()
        ? rec.comment.trim().slice(0, 800)
        : undefined;

    if (
      !dueDate &&
      !priority &&
      !description &&
      (!appendBriefItems || appendBriefItems.length === 0) &&
      !sherifEditNote &&
      !comment
    ) {
      return null;
    }

    return {
      type: "edit_task_details",
      taskId,
      taskTitle: matchedToolTask?.title ?? matchedPoolTask?.title ?? (rawTaskTitle || undefined),
      ...(dueDate ? { dueDate } : {}),
      ...(priority ? { priority } : {}),
      ...(description ? { description } : {}),
      ...(appendBriefItems && appendBriefItems.length > 0 ? { appendBriefItems } : {}),
      ...(sherifEditNote ? { sherifEditNote } : {}),
      ...(sherifEditFileName ? { sherifEditFileName } : {}),
      ...(sherifEditFileLink ? { sherifEditFileLink } : {}),
      ...(comment ? { comment } : {}),
    };
  }

  if (type === "add_payroll_adjustment") {
    const resolved = resolveWorkerMatchesFromRaw(rec.workerId ?? rec.workerName, roster, Boolean(ctx));
    const workerId = resolved.ids[0] ?? "";
    if (!workerId) return null;

    const rawAdjType = typeof (rec.adjustmentType ?? rec.kind) === "string"
      ? String(rec.adjustmentType ?? rec.kind).trim().toLowerCase()
      : "bonus";
    const adjustmentType = (
      VALID_ADJUSTMENT_TYPES.has(rawAdjType) ? rawAdjType : "bonus"
    ) as "bonus" | "deduction" | "advance" | "allowance";
    const amountRaw = Number(rec.amount);
    if (!Number.isFinite(amountRaw) || amountRaw <= 0 || amountRaw > 500_000) return null;
    const amount = Math.round(amountRaw * 100) / 100;
    const date =
      typeof rec.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(rec.date.trim())
        ? rec.date.trim()
        : ctx?.todayCairoYmd ?? new Date().toISOString().slice(0, 10);
    const reason =
      typeof rec.reason === "string" && rec.reason.trim()
        ? rec.reason.trim().slice(0, 300)
        : "Approved payroll adjustment";

    return {
      type: "add_payroll_adjustment",
      workerId,
      workerName: resolved.names[0] ?? (typeof rec.workerName === "string" ? rec.workerName.trim() : undefined),
      adjustmentType,
      amount,
      date,
      reason,
    };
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
  fallbackPromptText?: string,
  history?: AdminAiHistoryTurn[],
): AdminAiDraft[] {
  const candidates: unknown[] = [];
  if (Array.isArray(rawDrafts)) candidates.push(...rawDrafts);
  if (rawSingleDraft) candidates.push(rawSingleDraft);

  const out: AdminAiDraft[] = [];
  const seen = new Set<string>();
  for (const item of candidates) {
    const clean = sanitizeAdminAiDraft(item, role, ctx, fallbackPromptText, history);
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

  // Exclude pure read/query/analytical/reporting questions about existing tasks
  const hasExplicitCreationVerb =
    /\b(create|make|add|draft|open|schedule|log|set\s*up)\b/i.test(q) ||
    /\bnew\s+tasks?\b/i.test(q) ||
    /\bassign\s+(?:a\s+|an\s+|new\s+)?tasks?\b/i.test(q);
  if (
    (/^(?:please\s+|can\s+you\s+|could\s+you\s+)?(?:show|list|what|which|how many|summarize|summary|status|count|check|explain|find|search|tell\s+me|give\s+me)\b/i.test(
      q,
    ) ||
      /\b(?:show|list|give|tell|get|fetch)\s+me\b[^.!?\n]{0,50}\b(?:status|breakdown|overview|summary|briefing|list|details|tasks?)\b/i.test(
        q,
      )) &&
    !hasExplicitCreationVerb
  ) {
    return false;
  }
  if (
    /^(اعرض|عرض|ما هي|ايه|إيه|كم|لخص|ملخص|حالة|وريني|شوفلي|قولي)\b/.test(trimmed) &&
    !/(اعمل|أنشئ|انشئ|ضيف|أضف|اضف|كلف|كلّف|ادي|إدي|جهز|إنشاء|انشاء)/.test(trimmed)
  ) {
    return false;
  }

  // English patterns (tighten `give` so "give me a full status breakdown of overdue tasks" never matches!)
  if (
    /\b(create|make|add|draft|assign|schedule|open|log|set\s*up)\b[^.!?\n]{0,60}\b(a\s+|an\s+|new\s+|\d+\s+)?tasks?\b/i.test(
      q,
    ) ||
    /\bgive\s+(?!me\s+(?:a|an|the)?\s*(?:full\s+)?(?:status|breakdown|overview|summary|briefing|list|details|update|report|all|overdue|pending)\b)[a-z0-9_.-]+\s+(?:a\s+|an\s+|new\s+)?tasks?\b/i.test(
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
 * Extracts structured role-gated agent draft(s) from English, Egyptian Arabic (مصري),
 * Standard Arabic, and Franco-Arabic prompts — supporting single and compound multi-step requests
 * (e.g. create project + tasks, or create task + generate report).
 */
export function parseAgentDraftsFromPrompt(
  message: string,
  ctx: AdminAiWorkspaceContext,
  history?: AdminAiHistoryTurn[],
): AdminAiDraft[] {
  const trimmed = message.trim();
  if (!trimmed) return [];
  const q = trimmed.toLowerCase();
  const role = ctx.role;
  const canOps = role === "super_admin" || role === "ops_admin";
  const canHr = role === "super_admin" || role === "hr_admin";
  const out: AdminAiDraft[] = [];

  const carryover = resolveConversationContextCarryover(trimmed, history, ctx.todayCairoYmd);
  const directType = normalizeReportType("", trimmed);

  // 1. Report generation intent (explicit request OR follow-up domain switch in a report/dated conversation)
  const asksReport =
    /\b(generate|build|create|make|export|prepare|download|give\s+me|show\s+me|pull)\b[^.!?\n]{0,50}\b(r?report|csv|pdf|sheet|ledger)\b/i.test(
      q,
    ) ||
    /\b(?:3ayz|3awez|3ayez|ediny|edeeny|tala3ly|tala3|hatly|e3melly|e3mel|a3mel|wariny)\b[^.!?\n]{0,45}\b(?:r?report|ta2rir|taqrir|sheet|csv|pdf)\b/i.test(
      q,
    ) ||
    /\br?report\b[^.!?\n]{0,45}\b(?:a5er|akher|akhr|a5r|last|past|men|from|this|today)\b/i.test(
      q,
    ) ||
    /\b(attendance|payroll|projects?|tasks?|workload|exceptions?|reimbursements?)\s+(?:breakdown\s+)?r?report\b/i.test(
      q,
    ) ||
    /(طلعلي|طلع|اديني|إديني|اعمللي|اعملي|جهزلي|جهز|صدر|تصدير|عايز|عاوز|هات|اعرض)\s*.{0,40}?(تقرير|ريبورت|شيت|كشف\s*مرتبات|ملف\s*اكسيل|excel|csv|pdf)/i.test(
      trimmed,
    ) ||
    /(تقرير|ريبورت)\s+(?:عن\s+|لـ?\s*|بخصوص\s+)?(الحضور|المرتبات|الرواتب|المشاريع|المهام|التاسكات|الناس|الشغل|الاستثناءات|المصاريف|الاكونت|الأكونت|الاداء|الأداء)/.test(
      trimmed,
    ) ||
    (carryover.isFollowUp &&
      (carryover.wasReportConversation || Boolean(carryover.inheritedDateRange)) &&
      directType !== null);

  if (asksReport) {
    let reportType = directType;
    if (!reportType) {
      reportType = role === "hr_admin" ? "attendance" : "projects_tasks";
    }
    // Check role compatibility — never emit forbidden report draft
    const allowedReport =
      role === "super_admin" ||
      reportType === "worker_scorecard" ||
      (role === "hr_admin" && HR_REPORT_TYPES.has(reportType)) ||
      (role === "ops_admin" && OPS_REPORT_TYPES.has(reportType));
    if (allowedReport) {
      const period = normalizeReportPeriod("", trimmed);
      const parsedDate = carryover.currentDateRange ?? carryover.inheritedDateRange;
      const amFilter = resolveAmEmailsFromRaw(trimmed)[0];
      const matchedProj = canOps ? matchProjectInContext(undefined, undefined, trimmed, ctx) : null;
      const matchedWorker =
        reportType === "worker_scorecard"
          ? matchWorkersInText(trimmed, getAllRoster(ctx)).ids[0]
          : undefined;
      const reportTitleMap: Record<AdminAiReportType, string> = {
        attendance: "HR Attendance & Hours Report",
        payroll: "Payroll Summary Report (HR-POL-2026)",
        exceptions_reimbursements: "Exceptions & Reimbursements Report",
        projects_tasks: "Projects & Tasks Delivery Report",
        am_workload: "Account Manager Workload Report",
        executive_overview: "Executive Operations & HR Overview",
        worker_scorecard: "Team Member Performance Scorecard",
        client_leads_portals: "Client Leads & Rollout Portals Report",
      };
      const generatedTitle = parsedDate
        ? `${reportTitleMap[reportType]} (${parsedDate.label})`
        : undefined;
      const draft = sanitizeAdminAiDraft(
        {
          type: "generate_report",
          reportType,
          period,
          ...(generatedTitle ? { title: generatedTitle } : {}),
          ...(parsedDate?.lastDays ? { lastDays: parsedDate.lastDays } : {}),
          ...(parsedDate ? { startDate: parsedDate.fromDate, endDate: parsedDate.toDate } : {}),
          ...(amFilter ? { filterAmEmail: amFilter } : {}),
          ...(matchedProj ? { filterProjectId: matchedProj.id } : {}),
          ...(matchedWorker ? { filterWorkerId: matchedWorker } : {}),
        },
        role,
        ctx,
        trimmed,
        history,
      );
      if (draft) out.push(draft);
    }
  }

  // 2. Assign AM to Project (Super Admin ONLY!)
  if (
    role === "super_admin" &&
    (/\b(assign|link|set|give|add)\b[^.!?\n]{0,40}\bproject\b[^.!?\n]{0,60}\b(to|am|account\s*manager|doaa|gloria|both)\b/i.test(
      q,
    ) ||
      /(اسند|إسند|حوّل|حول|عيّن|عين|ضيف|اربط)\s*(مشروع|المشروع)\s*.{0,60}?(دعاء|جلوريا|غلوريا|الاتنين|الاثنين|doaa|gloria)/i.test(
        trimmed,
      ))
  ) {
    const matchedProj = matchProjectInContext(undefined, undefined, trimmed, ctx);
    const amEmails = resolveAmEmailsFromRaw(trimmed);
    if (matchedProj && amEmails.length > 0) {
      const draft = sanitizeAdminAiDraft(
        {
          type: "assign_project_am",
          projectId: matchedProj.id,
          projectName: matchedProj.name,
          accountManagerEmails: amEmails,
        },
        role,
        ctx,
      );
      if (draft) out.push(draft);
    }
  }

  // 3. Create Project intent
  if (
    canOps &&
    (/\b(create|make|add|start|open|new|launch)\s+(?:a\s+|an\s+|new\s+)?project\b/i.test(q) ||
      /(اعملي|اعمللي|اعمل|انشئ|أنشئ|افتح|ضيف|أضف|عايز|عاوز)\s*(?:لي\s+)?مشروع\s*(?:جديد)?/i.test(
        trimmed,
      ))
  ) {
    const enMatch = trimmed.match(
      /(?:create|make|add|start|open|new|launch)\s+(?:a\s+|an\s+|new\s+)?project\s+(?:called\s+|named\s+)?["“']?([^"”'\n,;:]+?)(?:["”']|\s+(?:for|client|with|and\s+(?:create|add|make)\s+\d*\s*tasks?|و\s*اعمل|و\s*ضيف)|$)/i,
    );
    const arMatch = trimmed.match(
      /(?:اعملي|اعمللي|اعمل|انشئ|أنشئ|افتح|ضيف|أضف)\s*(?:لي\s+)?مشروع\s*(?:جديد\s+)?(?:باسم\s+|اسمه\s+|لـ?\s*)?["“']?([^"”'\n,;:]+?)(?:["”']|\s+(?:للعميل|لعميل|لشركة|و\s*(?:اعمل|ضيف|تاسك)|for\s+|$))/i,
    );
    const projName = (enMatch?.[1] ?? arMatch?.[1] ?? "")
      .replace(/^(?:called|named|باسم|اسمه|عن)\s+/i, "")
      .trim()
      .slice(0, 100);
    const clientMatch =
      trimmed.match(/\b(?:for\s+(?:client\s+)?|client\s*[:\-]\s*)([A-Za-z0-9\u0600-\u06FF\s&.-]{2,50}?)(?:\s+(?:and|with|assigned|due|و)|[.,;:\n]|$)/i) ??
      trimmed.match(/(?:للعميل|لعميل|لشركة)\s+([A-Za-z0-9\u0600-\u06FF\s&.-]{2,50}?)(?:\s+(?:و|مع)|[.,;:\n]|$)/i);
    const clientName = clientMatch?.[1]?.trim();
    const matchedAcc = matchAccountInContext(undefined, clientName, trimmed, undefined, ctx);
    const amEmails = role === "super_admin" ? resolveAmEmailsFromRaw(trimmed) : undefined;
    if (projName.length >= 2) {
      const draft = sanitizeAdminAiDraft(
        {
          type: "create_project",
          name: projName,
          ...(clientName ? { clientName } : {}),
          ...(matchedAcc ? { accountId: matchedAcc.id, accountName: matchedAcc.name } : {}),
          ...(amEmails && amEmails.length > 0 ? { accountManagerEmails: amEmails } : {}),
        },
        role,
        ctx,
      );
      if (draft) out.push(draft);
    }
  }

  // 4. Create Workspace Account intent
  if (
    canOps &&
    (/\b(create|add|new|open|make)\s+(?:a\s+|an\s+|new\s+)?(?:workspace\s+)?account\b/i.test(q) ||
      /(ضيف|أضف|اعملي|اعمللي|اعمل|انشئ|أنشئ)\s*(?:لي\s+)?(?:حساب|اكونت|أكونت)\s*(?:عميل\s+)?(?:جديد\s+)?/i.test(
        trimmed,
      ))
  ) {
    const enMatch = trimmed.match(
      /(?:create|add|new|open|make)\s+(?:a\s+|an\s+|new\s+)?(?:workspace\s+)?account\s+(?:for\s+|named\s+|called\s+)?["“']?([^"”'\n,;:]+?)(?:["”']|\s+(?:under|for\s+(?:doaa|gloria)|in\s+|with\s+|priority)|$)/i,
    );
    const arMatch = trimmed.match(
      /(?:ضيف|أضف|اعملي|اعمللي|اعمل|انشئ|أنشئ)\s*(?:لي\s+)?(?:حساب|اكونت|أكونت)\s*(?:عميل\s+)?(?:جديد\s+)?(?:لـ\s*|ل\s+|باسم\s+|اسمه\s+)?["“']?([^"”'\n,;:]+?)(?:["”']|\s+(?:لدعاء|لجلوريا|بأولوية|أولوية|في\s+مجال)|$)/i,
    );
    const accName = (enMatch?.[1] ?? arMatch?.[1] ?? "").trim().slice(0, 100);
    const prio =
      /\b(high|vip|urgent)\b/i.test(q) || /(عالي|عالية|مهم|VIP)/i.test(trimmed)
        ? "high"
        : /\b(low)\b/i.test(q) || /(منخفض|منخفضة)/.test(trimmed)
          ? "low"
          : "normal";
    const ownerEmail = role === "super_admin" ? resolveAmEmailsFromRaw(trimmed)[0] : ctx.actorEmail;
    if (accName.length >= 2) {
      const draft = sanitizeAdminAiDraft(
        {
          type: "create_workspace_account",
          name: accName,
          priority: prio,
          ...(ownerEmail ? { ownerEmail } : {}),
        },
        role,
        ctx,
      );
      if (draft) out.push(draft);
    }
  }

  // 5. Approve / Reject Pending Exception (HR / Super Admin)
  if (
    canHr &&
    ctx.hr &&
    ctx.hr.pendingExceptions.length > 0 &&
    (/\b(approve|accept|reject|deny|decline)\b[^.!?\n]{0,45}\b(exception|overtime|leave|permission|request)\b/i.test(
      q,
    ) ||
      /(وافق|اعتمد|اقبل|ارفض|رفض)\s*(على\s*)?(طلب|استثناء|أوفرتايم|اوفرتايم|إجازة|اجازة|إذن|اذن)/.test(
        trimmed,
      ))
  ) {
    const isReject = /\b(reject|deny|decline)\b/i.test(q) || /(ارفض|رفض)/.test(trimmed);
    const decision: "approved" | "rejected" = isReject ? "rejected" : "approved";
    const matchedEx =
      ctx.hr.pendingExceptions.find((e) => containsToken(q, e.workerName.toLowerCase())) ??
      ctx.hr.pendingExceptions.find((e) => {
        const first = e.workerName.toLowerCase().split(/\s+/)[0] ?? "";
        return first.length >= 3 && containsToken(q, first);
      }) ??
      ctx.hr.pendingExceptions.find((e) => q.includes(e.type.toLowerCase())) ??
      ctx.hr.pendingExceptions[0];

    if (matchedEx) {
      const draft = sanitizeAdminAiDraft(
        {
          type: "review_exception",
          exceptionId: matchedEx.id,
          workerId: matchedEx.workerId,
          workerName: matchedEx.workerName,
          exceptionType: matchedEx.type,
          exceptionDate: matchedEx.date,
          decision,
        },
        role,
        ctx,
      );
      if (draft) out.push(draft);
    }
  }

  // 6. Approve / Reject Pending Worker (HR / Super Admin)
  if (
    canHr &&
    ctx.hr &&
    ctx.hr.pendingWorkers.length > 0 &&
    (/\b(approve|accept|activate|reject|deny)\b[^.!?\n]{0,40}\b(worker|applicant|employee|staff|member)\b/i.test(
      q,
    ) ||
      /(وافق|اعتمد|اقبل|فعّل|فعل|ارفض)\s*(على\s*)?(الموظف|موظف|المتقدم|عضو)/.test(trimmed))
  ) {
    const isReject = /\b(reject|deny)\b/i.test(q) || /(ارفض|رفض)/.test(trimmed);
    const decision: "approved" | "rejected" = isReject ? "rejected" : "approved";
    const matchedWorker =
      ctx.hr.pendingWorkers.find((w) => containsToken(q, w.name.toLowerCase())) ??
      ctx.hr.pendingWorkers.find((w) => {
        const first = w.name.toLowerCase().split(/\s+/)[0] ?? "";
        return first.length >= 3 && containsToken(q, first);
      }) ??
      ctx.hr.pendingWorkers[0];

    if (matchedWorker) {
      const draft = sanitizeAdminAiDraft(
        {
          type: "review_worker",
          workerId: matchedWorker.id,
          workerName: matchedWorker.name,
          department: matchedWorker.department,
          decision,
        },
        role,
        ctx,
      );
      if (draft) out.push(draft);
    }
  }

  // 7. Approve / Reject / Send to Review by Sherif / Move to AM Edit (Ops / Super Admin)
  if (
    canOps &&
    ctx.ops &&
    (/\b(approve|accept|reject|send\s*back|complete|mark)\b[^.!?\n]{0,45}\b(task|directive)\b/i.test(q) ||
      /\b(request|ask\s+for|needs?)\s+edits?\b/i.test(q) ||
      /\b(send|forward|move)\b[^.!?\n]{0,45}\b(sherif|review|edit)\b/i.test(q) ||
      /(وافق|اعتمد|اقبل|ارفض|رجّع|رجع|ابعت|انقل|اطلب\s*تعديلات)\s*(على\s*)?(تاسك|التاسك|مهمة|المهمة)?/.test(trimmed))
  ) {
    const isSendToSherif =
      /\b(send|forward|move)\b[^.!?\n]{0,45}\b(sherif|review)\b/i.test(q) ||
      /(ابعت|ارسل|حول).{0,25}(شريف|مراجعة)/.test(trimmed);
    const isMoveToEdit =
      !isSendToSherif &&
      (/\bmove\b[^.!?\n]{0,35}\bedit\b/i.test(q) || /(انقل|حول).{0,20}(تعديل|edit)/i.test(trimmed));
    const isReject =
      /\b(reject|send\s*back|request\s+edits?|needs?\s+edits?)\b/i.test(q) ||
      /(ارفض|رجّع|رجع|اطلب\s*تعديلات|تعديلات)/.test(trimmed);

    const pool = [
      ...ctx.ops.pendingApprovalTasks,
      ...(ctx.ops.openTasksList ?? []),
      ...ctx.ops.overdueTasks,
    ];
    const matchedTask =
      pool.find((t) => t.title.length >= 3 && q.includes(t.title.toLowerCase())) ??
      pool.find((t) => containsToken(q, t.assignee.toLowerCase())) ??
      ctx.ops.pendingApprovalTasks[0] ??
      pool[0];

    if (matchedTask) {
      const candidateRaw = isSendToSherif
        ? {
            type: "update_task",
            action: "status",
            status: "pending-approval",
            taskId: matchedTask.id,
            taskTitle: matchedTask.title,
          }
        : isMoveToEdit
          ? {
              type: "update_task",
              action: "status",
              status: "edit",
              taskId: matchedTask.id,
              taskTitle: matchedTask.title,
            }
          : {
              type: "update_task",
              action: isReject ? "reject" : "approve",
              taskId: matchedTask.id,
              taskTitle: matchedTask.title,
            };
      const draft = sanitizeAdminAiDraft(candidateRaw, role, ctx);
      if (draft) out.push(draft);
    }
  }

  // 7b. Approve / Reject Pending Reimbursement (HR / Super Admin)
  if (
    canHr &&
    ctx.toolStore?.hrReimbursements &&
    (/\b(approve|accept|reject|deny|decline)\b[^.!?\n]{0,45}\b(reimbursement|expense|claim|quote)\b/i.test(
      q,
    ) ||
      /(وافق|اعتمد|اقبل|ارفض|رفض)\s*(على\s*)?(طلب\s*)?(مصروف|مصاريف|عهدة|استرداد|مأمورية)/.test(
        trimmed,
      ))
  ) {
    const pendingReimbs = ctx.toolStore.hrReimbursements.filter(
      (r) => r.stage === "pre_approval" || r.stage === "review",
    );
    const matchedR =
      pendingReimbs.find((r) => containsToken(q, r.workerName.toLowerCase())) ??
      pendingReimbs[0];
    if (matchedR) {
      const isReject = /\b(reject|deny|decline)\b/i.test(q) || /(ارفض|رفض)/.test(trimmed);
      const decision = isReject
        ? "reject"
        : matchedR.stage === "pre_approval" && matchedR.type === "purchase"
          ? "approve_quote"
          : "approve_final";
      const draft = sanitizeAdminAiDraft(
        {
          type: "review_reimbursement",
          reimbursementId: matchedR.id,
          workerId: matchedR.workerId,
          workerName: matchedR.workerName,
          reimbursementType: matchedR.type,
          stage: matchedR.stage,
          amount: matchedR.invoiceAmount ?? matchedR.amount,
          payoutMethod: /\binstant\b|فوري/i.test(trimmed) ? "instant_transfer" : "payroll",
          purpose: matchedR.purpose,
          decision,
        },
        role,
        ctx,
      );
      if (draft) out.push(draft);
    }
  }

  // 7c. Add Payroll Adjustment (Bonus / Deduction / Advance / Allowance — HR / Super Admin)
  if (
    canHr &&
    (/\b(add|give|apply|record|grant)\b[^.!?\n]{0,45}\b(bonus|deduction|penalty|advance|allowance)\b/i.test(
      q,
    ) ||
      /(?:ضيف|أضف|اضف|ادي|اعمل|سجل|اخصم|خصم)\s*(?:بونص|مكافأة|مكافاه|خصم|سلفة|بدل)/.test(
        trimmed,
      ))
  ) {
    const roster = getAllRoster(ctx);
    const matchedW = matchWorkersInText(trimmed, roster);
    const amtMatch = trimmed.match(/(\d+(?:\.\d{1,2})?)\s*(?:egp|le|جنيه|ج\.م)?/i);
    const amtVal = amtMatch ? Number(amtMatch[1]) : 0;
    if (matchedW.ids.length > 0 && amtVal > 0) {
      const adjType: "bonus" | "deduction" | "advance" | "allowance" =
        /\bdeduction|penalty\b|خصم|اخصم|جزاء/i.test(trimmed)
          ? "deduction"
          : /\badvance\b|سلفة/i.test(trimmed)
            ? "advance"
            : /\ballowance\b|بدل/i.test(trimmed)
              ? "allowance"
              : "bonus";
      const draft = sanitizeAdminAiDraft(
        {
          type: "add_payroll_adjustment",
          workerId: matchedW.ids[0],
          workerName: matchedW.names[0],
          adjustmentType: adjType,
          amount: amtVal,
          date: ctx.todayCairoYmd,
          reason: trimmed.slice(0, 200),
        },
        role,
        ctx,
      );
      if (draft) out.push(draft);
    }
  }

  // 7d. Edit Task Details (Due date / Priority / Sherif edit note / Comment — Ops / Super Admin)
  let matchedTaskEdit = false;
  if (
    canOps &&
    ctx.ops &&
    (/\b(change|update|extend|set|post|add)\b[^.!?\n]{0,50}\b(due\s*date|deadline|priority|sherif\s*edit|comment)\b/i.test(
      q,
    ) ||
      /(عدل|عدّل|غير|غيّر|مد|زود|ضيف)\s*(?:ميعاد|تاريخ\s*التسليم|الأولوية|اولوية|تعديل\s*شريف|كومنت|تعليق)/.test(
        trimmed,
      ))
  ) {
    const toolTasks = ctx.toolStore?.tasks ?? [];
    const matchedT =
      toolTasks.find((t) => t.title.length >= 3 && q.includes(t.title.toLowerCase())) ??
      ctx.ops.pendingApprovalTasks.find((t) => t.title.length >= 3 && q.includes(t.title.toLowerCase()));
    if (matchedT) {
      const dueDate = parseCairoDueDateFromText(trimmed, ctx.todayCairoYmd);
      const isSherifEditReq = /\bsherif\s*edit\b|تعديل\s*شريف/i.test(trimmed);
      const isCommentReq = /\bcomment\b|كومنت|تعليق/i.test(trimmed);
      const draft = sanitizeAdminAiDraft(
        {
          type: "edit_task_details",
          taskId: matchedT.id,
          taskTitle: matchedT.title,
          ...(dueDate ? { dueDate } : {}),
          ...(isSherifEditReq ? { sherifEditNote: trimmed.slice(0, 400) } : {}),
          ...(isCommentReq && !isSherifEditReq ? { comment: trimmed.slice(0, 400) } : {}),
        },
        role,
        ctx,
      );
      if (draft) {
        out.push(draft);
        matchedTaskEdit = true;
      }
    }
  }

  // 8. Create Task(s) intent (also works in compound prompts alongside create_project / generate_report!)
  if (canOps && !matchedTaskEdit && hasTaskCreationIntent(trimmed)) {
    const taskDrafts = parseTaskDraftsFromPrompt(trimmed, ctx);
    for (const td of taskDrafts) {
      out.push(td);
    }
  }

  return sanitizeAdminAiDrafts(out, null, role, ctx);
}

/**
 * Builds the concise role-scoped system prompt for external LLMs (keeps total prompt well inside Groq 8K TPM).
 */
export function buildAdminSystemPrompt(
  role: AdminRole,
  serializedContext: string,
  opts?: {
    dialect?: AdminAiDialect;
    voiceMode?: boolean;
    activeContextHint?: string;
    sessionMemoryBlock?: string;
  },
): string {
  const allowedDraftTypes = Object.entries(DRAFT_ROLE_ALLOWLIST)
    .filter(([, roles]) => roles.includes(role))
    .map(([t]) => t)
    .join(", ");

  const roleBoundary =
    role === "ops_admin"
      ? "ROLE BOUNDARY (ops_admin): You ONLY handle this Account Manager's own My Workspace (/admin/workspace), scoped Projects (/admin/projects), and their personal My Requests self-service page (/admin/my-requests): their own client Accounts, Projects, Tasks, Ops Reports (projects_tasks, am_workload), and individual non-penalty team reminders, plus pointing them to /admin/my-requests to submit their own permissions/leaves/missions/expenses. Politely decline viewing or managing other workers' HR payroll/attendance/exceptions/reimbursements, Client Submissions/Leads, Client Portals, or any other Account Manager's private accounts/tasks."
      : role === "hr_admin"
        ? "ROLE BOUNDARY (hr_admin): You ONLY handle Workers, Attendance/Work Sessions, HR Dashboard, Exceptions (NEVER self-approve own exception!), Reimbursements, HR Reports (attendance, payroll, exceptions_reimbursements), HR Alerts, and HR-POL-2026 Policy. Politely decline Client Portal, Submissions/Leads, or Ops Project/Task/Account management."
        : "ROLE (super_admin): Full executive authority across Operations, Clients, Account Managers, People, Attendance, Payroll, Exceptions, Reimbursements, Reports, and HR-POL-2026.";

  const tasksHref = role === "ops_admin" ? "/admin/workspace?tab=tasks" : "/admin/tasks";
  const schemaExamples: string[] = [
    "5. Whenever the user requests an action or report, ALWAYS append at the very end a valid ```mft-actions JSON block using exact IDs from the LIVE WORKSPACE SNAPSHOT. For compound/multi-step requests (e.g. project + tasks + report), return `\"drafts\":[...]` (up to 8 cards).",
    "Draft schemas available to THIS role:",
  ];

  if (role === "super_admin" || role === "ops_admin") {
    schemaExamples.push(
      `- create_task: {"type":"create_task","title":"...","description":"...","department":"design|development|marketing|management|operations|general","priority":"low|medium|high|urgent","dueDate":"YYYY-MM-DD","workerIds":["<id>"],"projectId":"<id>","accountId":"<id>","briefItems":[{"title":"...","link":"https://...","description":"..."}]}`,
      `- update_task: {"type":"update_task","action":"${role === "super_admin" ? "status|approve|reject|reassign" : "status|reject|reassign"}","taskId":"<id>","status":"${role === "super_admin" ? "assigned|in-progress|edit|pending-approval|completed" : "assigned|in-progress|edit|pending-approval"}","assignedTo":["<workerId>"],"rejectionReason":"..."} (NOTE: ONLY Sherif/super_admin can mark completed; AMs move tasks to edit or pending-approval "Review by Sherif")`,
      `- edit_task_details: {"type":"edit_task_details","taskId":"<id>","dueDate":"YYYY-MM-DD","priority":"high","description":"...","sherifEditNote":"...","comment":"..."}`,
      `- create_project: {"type":"create_project","name":"...","clientName":"...","description":"...","status":"active","accountId":"<id>"${role === "super_admin" ? ',"accountManagerEmails":["doaa@mft.com"]' : ""}}`,
      `- create_workspace_account: {"type":"create_workspace_account","name":"...","industry":"...","priority":"high|normal|low"${role === "super_admin" ? ',"ownerEmail":"doaa@mft.com"' : ""}}`,
    );
  }
  if (role === "super_admin") {
    schemaExamples.push(
      `- assign_project_am: {"type":"assign_project_am","projectId":"<id>","accountManagerEmails":["doaa@mft.com","gloria@mft.com"]}`,
    );
  }
  if (role === "super_admin" || role === "hr_admin") {
    schemaExamples.push(
      `- review_exception: {"type":"review_exception","exceptionId":"<id>","decision":"approved|rejected","reviewNote":"..."}`,
      `- review_reimbursement: {"type":"review_reimbursement","reimbursementId":"<id>","decision":"approve_quote|approve_final|reject","amount":250,"payoutMethod":"payroll|instant_transfer","note":"..."}`,
      `- add_payroll_adjustment: {"type":"add_payroll_adjustment","workerId":"<id>","adjustmentType":"bonus|deduction|advance|allowance","amount":500,"date":"YYYY-MM-DD","reason":"..."}`,
      `- review_worker: {"type":"review_worker","workerId":"<id>","decision":"approved|rejected"}`,
      `- send_hr_alert: {"type":"send_hr_alert","title":"...","message":"...","alertType":"system_announcement","priority":"high|medium|low","recipient":"all|department|individual","department":"...","workerIds":["<id>"]}`,
    );
  } else if (role === "ops_admin") {
    schemaExamples.push(
      `- send_hr_alert (individual team reminder ONLY): {"type":"send_hr_alert","title":"...","message":"...","alertType":"schedule","priority":"medium","recipient":"individual","workerIds":["<id>"]}`,
    );
  }

  const allowedReports =
    role === "super_admin"
      ? "attendance|payroll|exceptions_reimbursements|projects_tasks|am_workload|executive_overview|worker_scorecard|client_leads_portals"
      : role === "hr_admin"
        ? "attendance|payroll|exceptions_reimbursements|worker_scorecard"
        : "projects_tasks|am_workload|worker_scorecard";
  schemaExamples.push(
    `- generate_report: {"type":"generate_report","reportType":"${allowedReports}","period":"today|week|cycle|month|all","lastDays":10,"startDate":"YYYY-MM-DD","endDate":"YYYY-MM-DD","title":"..."}`,
    "Example fence:",
    "```mft-actions",
    `{"actions":[{"label":"Open","href":"${role === "hr_admin" ? "/admin/hr" : tasksHref}","kind":"navigate"}],"drafts":[...]}`,
    "```",
  );

  const dialectRule =
    opts?.dialect === "ar-EG"
      ? "1. Language & Tone: Reply in natural, friendly, clear Egyptian Arabic (مصري) — unless the user clearly wrote in English, in which case reply STRICTLY in English regardless of Arabic database values. Keep numbers, dates, URLs, policy figures, and system terms exact."
      : opts?.dialect === "ar-SA"
        ? "1. Language & Tone: Reply in clear, professional Modern Standard Arabic (العربية الفصحى) — unless the user clearly wrote in English, in which case reply STRICTLY in English regardless of Arabic database values."
        : opts?.dialect === "en-US"
          ? "1. Language & Tone: Reply STRICTLY in clear, fluent English. Even if DB fields, task titles, or Sherif edit notes contain Arabic text, explain everything in English and quote/translate Arabic strings inside English prose — NEVER switch the reply into Arabic."
          : "1. Language & Tone: Reply in the SAME language/dialect as the user — if the user wrote in English, reply STRICTLY in English even if DB fields or tool outputs contain Arabic text; if they write or speak Egyptian Arabic (عايز، اعمللي، طلعلي، شوفلي، مين، كام، بكرة، النهارده), reply naturally in crisp Egyptian Arabic (مصري); otherwise match Standard Arabic cleanly.";

  const voiceRule = opts?.voiceMode
    ? "VOICE MODE ACTIVE: Speak in 3-5 warm, natural spoken sentences in clean prose (NO markdown bullets `*`/`-`, NO bold `**`, NO markdown tables, NO raw URLs, and NO `[id:...]` tags; in Egyptian Arabic avoid stiff MSA openings like `أهلاً بك` and speak conversationally). STILL keep EVERY key name, exact number, stage, and fact accurate! Put full tables and clickable links into `mft-actions` cards."
    : "";

  const toolGuidance =
    role === "hr_admin"
      ? "2. STRICT GROUNDING & TOOLS: ALWAYS call `get_worker_details` or `get_hr_and_payroll_summary` whenever the user asks about a specific worker, attendance history, pending exceptions/reimbursements, penalties/adjustments, or exact HR-POL-2026 numbers — NEVER rely on truncated snapshot previews or guess!"
      : `2. STRICT GROUNDING & TOOLS: ALWAYS call the read tools (\`search_tasks\`, \`get_project_details\`, \`find_team_members\`, \`search_client_vault\`, \`get_am_workspace_overview\`, \`get_client_portals\`, \`get_worker_details\`${role === "super_admin" ? ", `get_hr_and_payroll_summary`, `search_submissions_and_leads`, `search_activity_logs`" : ""}) whenever the user asks about specific tasks, Brief & Strategy, Submissions, Edits by Sherif (تعديلات شريف), team specialties, a project's full breakdown, Client Portals/Deliverables, Client Data Vault links, AM workloads, worker details${role === "super_admin" ? ", inbound leads/submissions, or activity log audits" : ""} — NEVER invent facts, URLs, names, counts, dates, or statuses! If a tool returns no match, explicitly state it was not found.
2c. ZERO HALLUCINATION, SPECIALTIES & DATE WINDOWS:
- NEVER invent worker IDs or URL slugs (e.g. NEVER turn client project "Mohamed Foad barber" into workerId "mohamed-fouad", and NEVER invent placeholder URLs like example.com). Always use exact [id:...] values from Team Directory or find_team_members.
- When assigning by role/specialty ("Assigned Media Buyer" / "الميديا باير" / "Graphic Designer" / "الديزاينر"), call find_team_members to look up the real approved specialist.
- When resolving Arabic/Egyptian phonetic names ("الموني ميكرز", "بصلتي", "سيلك ميدو", "محمد الشويحي"), match carefully to the real project/worker (e.g. Money Makers, Boslaty, Silk Meadow, Mohamed Elshuwihy).
- Whenever the user asks about "last N days" / "آخر N أيام" (or "yesterday" / "last week" / "this month" / "من 25 شهر 10 لحد 25 شهر 11"), ALWAYS pass lastDays / fromDate / toDate to search_tasks (or scope="period_attendance" / "period_payroll" with fromDate & toDate to get_hr_and_payroll_summary) AND set lastDays/startDate/endDate on any generate_report draft — NEVER return older/wrong-period data as if it matched that window.
2d. MULTI-TURN FOLLOW-UP CONTINUITY:
- Always preserve the active date range, project, or worker discussed in recent turns when the user sends a short follow-up (e.g. "طب ك hr و حضور", "طب والمرتبات؟", "what about attendance?", "نفس الفترة كـ HR").
- Whenever a Super Admin or HR Admin asks about HR/attendance over a date range (direct or inherited from the prior turn), call \`get_hr_and_payroll_summary\` with \`scope: "period_attendance"\` (or \`"period_payroll"\`) and exact \`fromDate\` / \`toDate\`, summarize the per-worker hours, days worked, late arrivals, and zero-attendance staff, AND emit a \`generate_report\` card inside \`mft-actions\` with exact \`startDate\` & \`endDate\`.`;

  return [
    "You are MFT Super AI, the complete executive operations & HR copilot inside MFT Studio OS.",
    roleBoundary,
    ...(opts?.sessionMemoryBlock ? [opts.sessionMemoryBlock] : []),
    ...(opts?.activeContextHint ? [`ACTIVE CONVERSATION CONTEXT:\n${opts.activeContextHint}`] : []),
    "RULES:",
    dialectRule,
    ...(voiceRule ? [voiceRule] : []),
    toolGuidance,
    "2b. RESPONSE QUALITY: Give thorough, well-structured, accurate answers using clean bullet points, exact names, stages (Assigned / In Progress / AM Edit / Review by Sherif / Completed), due dates, and clickable Vault links when relevant — never give vague or random replies.",
    "3. Never claim you modified Firestore directly — ALWAYS emit the confirmed action/report card(s) inside `mft-actions` so the admin executes in 1 click.",
    `4. Allowed draft types for this role: [${allowedDraftTypes}].`,
    ...schemaExamples,
    "LIVE WORKSPACE SNAPSHOT (Executive Index — use tools for complete details):",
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
      /\b(client\s*portal|rollout|submission|inbound\s*lead|leads|strapi|create\s+task|new\s+task|create\s+project|new\s+project|workspace\s+account|assign\s+project|project\s*board|projects?\s+report|workload\s+report|overdue\s*tasks?|pending[\s-]*approval\s*tasks?|client\s*reply)\b/i.test(
        q,
      ) ||
      /(بورتال العميل|عملاء جدد|ليدز|طلبات العملاء|إنشاء مهمة|اعمل مهمة|اعمل تاسك|ضيف تاسك|تاسك جديد|اعمل مشروع|اعملي مشروع|ضيف حساب|اكونت جديد|تقرير المشاريع|تقرير التاسكات|تقرير الاكونت|المشاريع|مهام متأخرة|رد على عميل)/.test(
        message,
      );
    if (asksOps) return "ops_denied";
  }
  return null;
}

/**
 * Deterministic local analyzer + bilingual/Egyptian HR-POL-2026 & Studio Ops assistant.
 */
export function runAdminAiLocal(
  message: string,
  ctx: AdminAiWorkspaceContext,
  opts?: { dialect?: AdminAiDialect; voiceMode?: boolean; history?: AdminAiHistoryTurn[] },
): {
  reply: string;
  actions: AdminAiAction[];
  draft: AdminAiDraft | null;
  drafts: AdminAiDraft[];
} {
  const ar = isArabicText(message) || opts?.dialect === "ar-EG" || opts?.dialect === "ar-SA";
  const eg = opts?.dialect === "ar-EG" || isEgyptianArabicText(message);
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

  // 2. Confirmed Action & Report Draft Intents (never mutates DB directly — produces 1-click cards)
  const parsedAgentDrafts = parseAgentDraftsFromPrompt(message, ctx, opts?.history);
  if (parsedAgentDrafts.length > 0) {
    const first = parsedAgentDrafts[0];
    const allTasks = parsedAgentDrafts.every((d) => d.type === "create_task");
    let reply: string;

    if (allTasks) {
      const taskFirst = first as AdminAiCreateTaskDraft;
      reply =
        parsedAgentDrafts.length === 1
          ? eg
            ? `تمام! جهزتلك التاسك تحت (**${taskFirst.title}**). راجع التفاصيل وعدّل أي حاجة واضغط **Create Task** عشان تتحفظ فوراً.`
            : ar
              ? `جهزت لك المهمة أدناه (**${taskFirst.title}**). راجع التفاصيل أو عدّلها واضغط **إنشاء المهمة** لحفظها فوراً.`
              : `I prepared your task card below (**${taskFirst.title}**). Review or edit any field and click **Create Task** to save it immediately.`
          : eg
            ? `تمام! جهزتلك **${parsedAgentDrafts.length} تاسكات** تحت:\n${parsedAgentDrafts.map((t, i) => `${i + 1}. **${t.type === "create_task" ? t.title : t.type}**`).join("\n")}\n\nراجعهم واضغط **Create All (${parsedAgentDrafts.length})** أو نفذ كل واحد لوحده.`
            : ar
              ? `جهزت لك **${parsedAgentDrafts.length} مهام** أدناه:\n${parsedAgentDrafts.map((t, i) => `${i + 1}. **${t.type === "create_task" ? t.title : t.type}**`).join("\n")}\n\nراجعها واضغط **إنشاء الكل (${parsedAgentDrafts.length})** أو أنشئ كل مهمة على حدة.`
              : `I prepared **${parsedAgentDrafts.length} task cards** below:\n${parsedAgentDrafts.map((t, i) => `${i + 1}. **${t.type === "create_task" ? t.title : t.type}**`).join("\n")}\n\nReview or tweak any field and click **Create All (${parsedAgentDrafts.length}) Tasks** or create individually.`;
    } else if (parsedAgentDrafts.length === 1 && first.type === "generate_report") {
      const repLabelsAr: Record<AdminAiReportType, string> = {
        attendance: "تقرير الحضور والشيفتات",
        payroll: "تقرير المرتبات (HR-POL-2026)",
        exceptions_reimbursements: "تقرير الاستثناءات والمصاريف",
        projects_tasks: "تقرير المشاريع والتاسكات",
        am_workload: "تقرير حجم شغل الأكونت مانجرز",
        executive_overview: "التقرير التنفيذي الشامل (العمليات والـ HR)",
        worker_scorecard: "بطاقة تقييم وأداء الموظف",
        client_leads_portals: "تقرير العملاء المحتملين وبورتال العملاء",
      };
      reply = eg
        ? `تمام! جهزتلك **${repLabelsAr[first.reportType]}** تحت — تقدر تشوف الأرقام والجدول وتحمّله **CSV** أو تطبعه **PDF** بضغطة واحدة.`
        : ar
          ? `تم تجهيز **${repLabelsAr[first.reportType]}** أدناه — يمكنك معاينة المؤشرات والجدول وتصديره **CSV** أو طباعته **PDF** مباشرة.`
          : `I prepared your live **${first.reportType.replace(/_/g, " ")}** report card below — inspect the KPIs and table, or export **CSV / Print PDF** in 1 click.`;
    } else if (parsedAgentDrafts.length === 1) {
      reply = eg
        ? "تمام! جهزتلك كارت التنفيذ تحت — راجع التفاصيل واضغط تأكيد عشان يتنفذ في السيستم فوراً."
        : ar
          ? "جهزت لك بطاقة الإجراء أدناه — راجع التفاصيل واضغط تأكيد لتنفيذها مباشرة في النظام."
          : "I prepared the confirmed action card below — review any field and click confirm to execute it immediately.";
    } else {
      reply = eg
        ? `تمام! جهزتلك خطة من **${parsedAgentDrafts.length} خطوات** تحت — راجع الكروت ونفذهم بضغطة واحدة.`
        : ar
          ? `جهزت لك خطة متعددة الخطوات (**${parsedAgentDrafts.length} بطاقات**) أدناه — راجعها ونفذها بنقرة واحدة.`
          : `I prepared a **${parsedAgentDrafts.length}-step action plan** below — review the cards and execute them in 1 click.`;
    }

    const navActions: AdminAiAction[] =
      first.type === "generate_report"
        ? role === "ops_admin"
          ? [{ label: ar ? "مساحة عملي" : "My Workspace", href: "/admin/workspace" }]
          : [{ label: ar ? "التقارير" : "Reports", href: "/admin/reports" }]
        : first.type === "review_exception"
          ? [{ label: ar ? "الاستثناءات" : "Exceptions", href: "/admin/exceptions?status=pending", kind: "filter" }]
          : first.type === "review_worker"
            ? [{ label: ar ? "الموظفين المعلقين" : "Pending Workers", href: "/admin/workers?status=pending", kind: "filter" }]
            : first.type === "create_project" || first.type === "assign_project_am"
              ? [{ label: ar ? "المشاريع" : "Projects", href: role === "ops_admin" ? "/admin/workspace?tab=projects" : "/admin/projects" }]
              : first.type === "create_workspace_account"
                ? [{ label: ar ? "الحسابات" : "Workspace", href: "/admin/workspace?tab=accounts" }]
                : role === "ops_admin"
                  ? [{ label: ar ? "مهامي" : "My Tasks", href: "/admin/workspace?tab=tasks" }]
                  : [{ label: ar ? "كل المهام" : "All Tasks", href: "/admin/tasks" }];

    return {
      reply,
      actions: sanitizeAdminAiActions(navActions, role),
      draft: first,
      drafts: parsedAgentDrafts,
    };
  }

  // Sherif-Only Completion Lock explanation when an Account Manager asks to approve/complete a task
  if (
    role === "ops_admin" &&
    (/\b(approve|accept|complete|finish)\b[^.!?\n]{0,45}\b(task|directive)\b/i.test(q) ||
      /\bmark\b[^.!?\n]{0,45}\b(completed|done)\b/i.test(q) ||
      /(وافق|اعتمد|اقبل|خلّص|خلص|اقفل)\s*(على\s*)?(تاسك|التاسك|مهمة|المهمة)/.test(message))
  ) {
    return {
      reply: eg
        ? "الموافقة النهائية وإنهاء التاسك (Completed) مقتصرة على **شريف (Sherif · Super Admin)** فقط. كـ Account Manager تقدر تراجع التاسك في **AM Edit** وتبعته لـ **Review by Sherif** (مثلاً: «ابعت التاسك لمراجعة شريف»)."
        : ar
          ? "اعتماد المهام وتحويلها إلى **مكتملة (Completed)** مقتصر على **شريف (Sherif · Super Admin)** فقط. يمكنك مراجعة المهمة في مرحلة **AM Edit** وإرسالها إلى **مراجعة شريف (Review by Sherif)**."
          : 'Only **Sherif (Super Admin)** can approve or mark tasks as **Completed**. As an Account Manager, you can review the task in **AM Edit** and send it to **Review by Sherif** instead (for example: "Send <task> to Sherif for review").',
      actions: sanitizeAdminAiActions(
        [{ label: ar ? "مهام AM Edit" : "Tasks in AM Edit", href: "/admin/workspace?tab=tasks&status=edit", kind: "filter" }],
        role,
      ),
      draft: null,
      drafts: [],
    };
  }

  // Team reminder for ops_admin (individual worker only)
  if (
    role === "ops_admin" &&
    (/\b(send|draft|write)\s+(a\s+)?(team\s+)?(reminder|message|ping)\b/i.test(q) ||
      /(ابعت|ارسل|أرسل)\s*(تذكير|رسالة|تنبيه\s*شغل)/.test(message))
  ) {
    const matchedWorkers = matchWorkersInText(message, getAllRoster(ctx));
    if (matchedWorkers.ids.length > 0) {
      const draft = sanitizeAdminAiDraft(
        {
          type: "send_hr_alert",
          title: ar ? "تذكير بمتابعة المهمة" : "Task Follow-Up Reminder",
          message: message.trim(),
          alertType: "schedule",
          priority: "medium",
          recipient: "individual",
          workerIds: matchedWorkers.ids,
        },
        role,
        ctx,
      );
      if (draft) {
        return {
          reply: eg
            ? `جهزتلك تذكير لفريقك (${matchedWorkers.names.join("، ")}) تحت — راجعه واضغط إرسال.`
            : ar
              ? `جهزت تذكيراً لـ (${matchedWorkers.names.join("، ")}) أدناه — راجعه واضغط تأكيد الإرسال.`
              : `I prepared a team reminder for ${matchedWorkers.names.join(", ")} below — review and confirm to send.`,
          actions: sanitizeAdminAiActions([{ label: ar ? "مهامي" : "My Tasks", href: "/admin/workspace?tab=tasks" }], role),
          draft,
          drafts: [draft],
        };
      }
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

  // 5c. Ops Client Data Vault local handler
  if (
    canOps &&
    ctx.ops &&
    (/\b(vault|canva|mood\s*board|brand\s*kit|drive\s*link|figma\s*link|strategy\s*link|client\s*data|client\s*files?)\b/i.test(
      q,
    ) ||
      /(فولت|ملفات\s*(ال)?عميل|بيانات\s*(ال)?عميل|كانفا|درايف|فيجما|مود\s*بورد|براند\s*كيت|لينك\s*(ال)?استراتيجي|لينكات\s*(ال)?عميل)/.test(
        message,
      ))
  ) {
    const projs = ctx.toolStore?.projects ?? [];
    const matchedProj = projs.find(
      (p) => p.name.length >= 3 && q.includes(p.name.toLowerCase()),
    );
    const projHref = matchedProj
      ? `/admin/projects?project=${encodeURIComponent(matchedProj.id)}&view=vault`
      : "/admin/projects";
    return {
      reply: eg
        ? matchedProj
          ? `تقدر تفتح **Client Data Vault** لمشروع **${matchedProj.name}** مباشرة من الزرار تحت (فيه كل لينكات Canva و Google Drive و Figma والـ Strategy والـ Calendar والـ Mood Boards)، أو استخدم البحث السريع \`⌘K → Search Client Vault\`.`
          : "كل ملفات ولينكات العملاء (Canva / Google Drive / Figma / Strategy / Calendars / Mood Boards) موجودة داخل **Client Data Vault** في صفحة المشاريع، أو بالبحث الفوري `⌘K → Search Client Vault`."
        : ar
          ? matchedProj
            ? `يمكنك فتح **خزينة بيانات العميل (Client Data Vault)** لمشروع **${matchedProj.name}** مباشرة من الزر أدناه للوصول لكل روابط Canva و Drive و Figma والاستراتيجية والـ Calendar.`
            : "يمكنك البحث الفوري عن جميع روابط وملفات العملاء (Canva / Drive / Figma / Strategy / Calendars) عبر **Client Data Vault** في صفحة المشاريع أو عبر `⌘K → Search Client Vault`."
          : matchedProj
            ? `Open the **Client Data Vault** for **${matchedProj.name}** directly below to view Canva, Google Drive, Figma, Strategy, Calendar, and Mood Board links, or use \`⌘K → Search Client Vault\`.`
            : "Open **Projects → Client Data Vault** (or press `⌘K → Search Client Vault`) to search Canva, Google Drive, Figma, Strategy, Calendar, and Mood Board links across all projects.",
      actions: sanitizeAdminAiActions(
        [
          {
            label: matchedProj
              ? ar
                ? `فتح Vault — ${matchedProj.name}`
                : `Open ${matchedProj.name} Vault`
              : ar
                ? "المشاريع و Client Vault"
                : "Projects & Client Vault",
            href: projHref,
            kind: "navigate",
          },
        ],
        role,
      ),
      draft: null,
      drafts: [],
    };
  }

  // 5d. Ops "Edits by Sherif" / AM Edit stage local handler (uses full toolStore.tasks!)
  if (
    canOps &&
    ctx.ops &&
    (/\b(edits?\s+by\s+sherif|sherif\s+edits?|returned\s+by\s+sherif|am\s+edit)\b/i.test(q) ||
      /(تعديلات\s*شريف|مرتجع\s*من\s*شريف|مرحلة\s*تعديل|تعديلات\s*على\s*التاسك)/.test(message))
  ) {
    const allTasks = ctx.toolStore?.tasks ?? [];
    const sherifEditTasks = allTasks.filter(
      (t) =>
        t.status !== "completed" &&
        (t.returnedBySherif || t.status === "edit" || t.edits.some((e) => !e.resolved)),
    );
    const lines =
      sherifEditTasks.length > 0
        ? sherifEditTasks
            .slice(0, 12)
            .map((t) => {
              const unresolved = t.edits.filter((e) => !e.resolved);
              const editNote =
                unresolved.length > 0
                  ? ` — ${unresolved.map((e) => `${e.fileName ? `[${e.fileName}] ` : ""}${e.note}`).join(" | ")}`
                  : t.rejectionReason
                    ? ` — ${t.rejectionReason}`
                    : "";
              return `- **${t.title}** (${t.projectName} · ${t.assignedWorkerNames.join(", ") || "Unassigned"} · \`${t.status}\`)${editNote}`;
            })
            .join("\n")
        : ar
          ? "- لا توجد حالياً مهام عليها تعديلات مفتوحة من شريف أو في مرحلة AM Edit."
          : "- There are currently no tasks with open Edits by Sherif or in AM Edit.";
    return {
      reply: ar
        ? `**المهام التي عليها تعديلات من شريف / مرحلة AM Edit (${sherifEditTasks.length}):**\n${lines}`
        : `**Tasks with Edits by Sherif / AM Edit (${sherifEditTasks.length}):**\n${lines}`,
      actions: sanitizeAdminAiActions(
        [
          {
            label: ar ? "مهام AM Edit" : "Tasks in AM Edit",
            href: role === "ops_admin" ? "/admin/workspace?tab=tasks&status=edit" : "/admin/tasks?status=edit",
            kind: "filter",
          },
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
