/**
 * Strictly RBAC-enforced Read Tools for MFT Admin Super AI native Function Calling.
 *
 * Isolation guarantees:
 * - `super_admin`: All 6 tools (`search_tasks`, `get_project_details`, `search_client_vault`,
 *   `get_am_workspace_overview`, `get_worker_details` [full HR+Ops], `get_hr_and_payroll_summary`).
 * - `ops_admin`: ONLY Ops-safe tools (`search_tasks`, `get_project_details`, `search_client_vault`,
 *   `get_am_workspace_overview`, `get_worker_details` [ONLY worker name, department, role & THIS AM's task load —
 *   ZERO attendance, salary, hourlyRate, hireDate, workSessions, exceptions, reimbursements, or penalties!]).
 *   NEVER receives `get_hr_and_payroll_summary`.
 * - `hr_admin`: ONLY HR tools (`get_worker_details` [full HR profile + lazy 7d workSessions/exceptions — ZERO ops tasks],
 *   `get_hr_and_payroll_summary`). NEVER receives ops/vault tools.
 * - All Firestore queries use <= 1 filter (index-free) and `vaultItems` collectionGroup is cached per request.
 */

import type { AdminRole } from "@/lib/admin/nav";
import {
  addDaysToYmd,
  cairoEndOfDayMs,
  cairoStartOfDayMs,
  formatCairoTime,
} from "@/lib/admin/cairoTime";
import {
  DEFAULT_HR_SETTINGS,
  calculateAttendancePolicy,
  computePayrollForWorker,
  sessionDateYmd,
  workerSessionsInRange,
  type ApprovedOvertimeItem,
  type HrSettings,
  type PayrollAdjustment,
  type SessionForHr,
} from "@/lib/admin/hrReports";
import { isVerifiedAdminStaffSession } from "@/lib/admin/staffShiftLifecycle";
import {
  bilingualFuzzyMatch,
  matchRoleKeywords,
  normalizeBilingualText,
  parseDateRangeFromText,
  shiftYmd,
  workerHasRequestedRole,
} from "@/lib/admin/bilingualMatch";
import { effectiveSessionWorkMs, type SessionLike } from "@/lib/admin/workTime";
import { toMillisSafe } from "@/lib/admin/shiftLifecycle";
import {
  detectVaultPlatformFromUrl,
  formatVaultMonthLabel,
  getVaultPlatformDisplayLabel,
  resolveVaultCategory,
  smartSearchVaultItems,
  type ProjectVaultItem,
  type VaultPlatform,
} from "@/lib/admin/projectVault";
import type { AiToolDefinition } from "@/lib/server/aiGateway";
import type {
  AdminAiWorkspaceContext,
  AdminToolTaskRecord,
} from "@/lib/server/adminAiContext";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { FirestoreDocRecord, ServerFirestoreClient } from "@/lib/server/firestoreRest";
import {
  queryActivityLogsFromSupabase,
  queryClientVaultIndex,
  type ClientVaultIndexRow,
  type SupabaseServerEnv,
} from "@/lib/server/supabaseServer";
import { ARC_DEFAULT_PORTAL, type ClientRolloutPortal } from "@/lib/admin/clientPortalTypes";

const VALID_ADMIN_VAULT_PLATFORMS = new Set<VaultPlatform>([
  "canva",
  "drive",
  "figma",
  "notion",
  "loom",
  "social",
  "other",
]);

function mapSupabaseVaultRow(
  row: ClientVaultIndexRow,
  projectNameById: Map<string, string>,
): ProjectVaultItem {
  const rawPlat = (row.platform || "").trim().toLowerCase() as VaultPlatform;
  const platform: VaultPlatform = VALID_ADMIN_VAULT_PLATFORMS.has(rawPlat)
    ? rawPlat
    : detectVaultPlatformFromUrl(row.url);
  const resolvedCat = resolveVaultCategory(row.category, row.category_label);
  const projectName =
    row.project_name?.trim() || projectNameById.get(row.project_id) || row.project_id;
  return {
    id: row.id,
    projectId: row.project_id,
    projectName,
    clientName: row.client_name ?? null,
    platform,
    platformLabel: getVaultPlatformDisplayLabel(platform, row.platform_label),
    category: resolvedCat.category,
    categoryLabel: resolvedCat.categoryLabel,
    monthKey: row.month_key || "evergreen",
    monthLabel: row.month_label || formatVaultMonthLabel(row.month_key || "evergreen"),
    title: row.title,
    url: row.url,
    description: row.description ?? null,
    tags: Array.isArray(row.tags) ? row.tags : [],
    createdByUid: "",
    createdByEmail: "",
    createdByName: row.created_by_name || "Team",
    createdByRole: "team",
    updatedByUid: "",
    updatedByEmail: "",
    updatedByName: row.updated_by_name || row.created_by_name || "Team",
    updatedByRole: "team",
    updatedAt: row.updated_at || null,
  };
}

const SEARCH_TASKS_DEF: AiToolDefinition = {
  name: "search_tasks",
  description:
    "Search ALL studio/workspace tasks by project, worker, Account Manager, status stage (assigned, in-progress, edit, pending-approval, completed), Edits by Sherif, overdue flag, date range (lastDays / fromDate / toDate), or bilingual keyword. Returns timestamps (createdAt, updatedAt, completedAt, activityDate), briefItems, submissions, unresolved Edits by Sherif, assignedByName, priority, dueDate, and stage, plus per-project and per-worker summaries.",
  parameters: {
    type: "object",
    properties: {
      projectName: { type: "string", description: "Optional project name or ID filter (supports Arabic & English)" },
      workerName: { type: "string", description: "Optional assigned worker name or ID filter (supports Arabic & English)" },
      amEmail: { type: "string", description: "Optional Account Manager email or name (e.g. doaa@mft.com, Doaa, Gloria)" },
      status: {
        type: "string",
        description: "Optional task stage filter",
        enum: ["assigned", "in-progress", "edit", "pending-approval", "completed", "open"],
      },
      onlySherifEdits: {
        type: "boolean",
        description: "If true, return only tasks returned by Sherif or having unresolved Edits by Sherif",
      },
      overdueOnly: {
        type: "boolean",
        description: "If true, return only open tasks past their dueDate",
      },
      lastDays: {
        type: "number",
        description: "Filter to tasks created, updated, or completed in the last N Cairo days (e.g. 10 for 'last 10 days' / 'آخر 10 أيام')",
      },
      fromDate: {
        type: "string",
        description: "Optional start date YYYY-MM-DD (inclusive)",
      },
      toDate: {
        type: "string",
        description: "Optional end date YYYY-MM-DD (inclusive)",
      },
      dateField: {
        type: "string",
        description: "Which timestamp to filter against (default: any_activity)",
        enum: ["any_activity", "created", "updated", "completed", "due"],
      },
      query: {
        type: "string",
        description: "Optional free-text Arabic/English search across title, description, brief items, and Sherif edits",
      },
      limit: { type: "number", description: "Max tasks to return (default 25, max 50)" },
    },
  },
};

const FIND_TEAM_MEMBERS_DEF: AiToolDefinition = {
  name: "find_team_members",
  description:
    "Find approved studio team members by job specialty/role (e.g. Media Buyer, Graphic Designer, Video Editor, Copywriter, Account Manager), department, or bilingual name (Arabic or English). Strictly checks real team roster and flags if a queried name belongs to a client project instead of staff.",
  parameters: {
    type: "object",
    properties: {
      roleOrSpecialty: {
        type: "string",
        description: "Job role or specialty (e.g. 'Media Buyer', 'الميديا باير', 'Graphic Designer', 'Video Editor', 'Account Manager')",
      },
      nameOrQuery: {
        type: "string",
        description: "Optional worker name (Arabic or English) or email prefix to verify",
      },
      department: {
        type: "string",
        description: "Optional department filter (marketing, design, video, content, web, management)",
      },
    },
  },
};

const GET_PROJECT_DETAILS_DEF: AiToolDefinition = {
  name: "get_project_details",
  description:
    "Fetch complete details for a specific project by ID or name: metadata, owning Account Managers, 5-stage task counts, open/edit/review tasks with brief & Sherif edit counts, and all Client Data Vault links (Canva, Drive, Figma, Strategy, Calendar, Mood Boards) stored in this project.",
  parameters: {
    type: "object",
    properties: {
      projectIdOrName: {
        type: "string",
        description: "Project ID or partial/full project or client name (Arabic or English)",
      },
    },
    required: ["projectIdOrName"],
  },
};

const SEARCH_CLIENT_VAULT_DEF: AiToolDefinition = {
  name: "search_client_vault",
  description:
    "Search the Client Data Vault (Canva, Google Drive, Figma, Notion, Loom, Social, Strategy, Calendars, Mood Boards, Brand Kits, References) across studio projects with bilingual EN/Arabic and typo-tolerant matching. Always use this when asked for client links, decks, folders, or vault files.",
  parameters: {
    type: "object",
    properties: {
      projectName: { type: "string", description: "Optional project name or ID filter" },
      platform: {
        type: "string",
        description: "Optional platform filter",
        enum: ["canva", "drive", "figma", "notion", "loom", "social", "other"],
      },
      category: {
        type: "string",
        description: "Optional category slug or label (e.g. strategy, calendar, mood-boards, brand-kit, references)",
      },
      month: {
        type: "string",
        description: "Optional month filter (YYYY-MM like 2026-11, month name like nov/نوفمبر, or evergreen)",
      },
      query: {
        type: "string",
        description: "Bilingual EN/Arabic typo-tolerant search query (e.g. 'strategy silk meadow nov', 'كالندر نوفمبر')",
      },
    },
  },
};

const GET_AM_WORKSPACE_OVERVIEW_DEF: AiToolDefinition = {
  name: "get_am_workspace_overview",
  description:
    "Inspect Account Manager workspaces (Doaa, Gloria, or Shared accounts): accounts, linked projects, and Who-Assigned-What task stage breakdown.",
  parameters: {
    type: "object",
    properties: {
      amEmailOrName: {
        type: "string",
        description: "Optional Account Manager name or email (e.g. 'doaa', 'gloria', 'shared')",
      },
    },
  },
};

const GET_WORKER_DETAILS_HR_DEF: AiToolDefinition = {
  name: "get_worker_details",
  description:
    "Fetch detailed profile for a worker by name or ID: department, role, hireDate, hourly/monthly pay info, today shift & workSessions hours (last 7 days by default, or custom fromDate/toDate/lastDays), pending/recent exceptions, reimbursements, penalties, and (for Super Admin) assigned tasks.",
  parameters: {
    type: "object",
    properties: {
      workerNameOrId: {
        type: "string",
        description: "Worker ID or partial/full name (Arabic or English)",
      },
      fromDate: {
        type: "string",
        description: "Optional start date YYYY-MM-DD for workSessions lookup",
      },
      toDate: {
        type: "string",
        description: "Optional end date YYYY-MM-DD for workSessions lookup",
      },
      lastDays: {
        type: "number",
        description: "Optional rolling day count (defaults to 7)",
      },
    },
    required: ["workerNameOrId"],
  },
};

const GET_WORKER_DETAILS_OPS_DEF: AiToolDefinition = {
  name: "get_worker_details",
  description:
    "Fetch a worker's non-sensitive team profile (name, department, role) and their current task workload inside your workspace.",
  parameters: {
    type: "object",
    properties: {
      workerNameOrId: {
        type: "string",
        description: "Worker ID or partial/full name",
      },
    },
    required: ["workerNameOrId"],
  },
};

const GET_HR_AND_PAYROLL_SUMMARY_DEF: AiToolDefinition = {
  name: "get_hr_and_payroll_summary",
  description:
    "Fetch full live HR & Payroll records without truncation: today's attendance (`today_attendance`), historical per-worker attendance for any date range (`period_attendance` with fromDate/toDate/lastDays), historical payroll estimates (`period_payroll` with fromDate/toDate/lastDays), full pending exceptions/reimbursements/workers queue (`pending_queue`), penalties & adjustments (`penalties_and_adjustments`), or HR-POL-2026 settings (`policy_2026`). ALWAYS pass fromDate/toDate (or choose `period_attendance` / `period_payroll`) whenever the user asks about a date range or follows up from a previous date-range question!",
  parameters: {
    type: "object",
    properties: {
      scope: {
        type: "string",
        description: "Which HR dataset to retrieve",
        enum: [
          "today_attendance",
          "period_attendance",
          "period_payroll",
          "pending_queue",
          "penalties_and_adjustments",
          "policy_2026",
        ],
      },
      fromDate: {
        type: "string",
        description: "Optional start date (YYYY-MM-DD) for period_attendance / period_payroll",
      },
      toDate: {
        type: "string",
        description: "Optional end date (YYYY-MM-DD) for period_attendance / period_payroll",
      },
      lastDays: {
        type: "number",
        description: "Optional rolling day window (e.g. 30 for last 30 days)",
      },
      workerNameOrId: {
        type: "string",
        description: "Optional worker name or ID filter",
      },
    },
    required: ["scope"],
  },
};

const GET_CLIENT_PORTALS_DEF: AiToolDefinition = {
  name: "get_client_portals",
  description:
    "Inspect live Client Rollout Portals (ARC & configured client portals): feed calendar posts, daily stories, milestones, paid media campaigns, contract sign-off, and client revision requests/approvals.",
  parameters: {
    type: "object",
    properties: {
      clientOrPortalName: {
        type: "string",
        description: "Optional client name, code, or portal ID filter (e.g. 'ARC')",
      },
      statusFilter: {
        type: "string",
        description: "Optional deliverable/milestone status filter",
        enum: ["all", "revision_requested", "ready_for_review", "approved", "delayed"],
      },
    },
  },
};

const SEARCH_SUBMISSIONS_AND_LEADS_DEF: AiToolDefinition = {
  name: "search_submissions_and_leads",
  description:
    "Search inbound client leads & submissions from /admin/submissions by status (new, contacted, in-progress, completed), service, date range, or name/company/email keyword.",
  parameters: {
    type: "object",
    properties: {
      status: {
        type: "string",
        description: "Optional lead status filter",
        enum: ["all", "new", "contacted", "in-progress", "completed"],
      },
      service: {
        type: "string",
        description: "Optional requested service slug or keyword (e.g. branding, media-buying, web-development)",
      },
      query: {
        type: "string",
        description: "Optional search across fullName, company, email, phone, or projectDescription",
      },
      lastDays: {
        type: "number",
        description: "Optional rolling window of days",
      },
      fromDate: {
        type: "string",
        description: "Optional start date YYYY-MM-DD",
      },
      toDate: {
        type: "string",
        description: "Optional end date YYYY-MM-DD",
      },
      limit: {
        type: "number",
        description: "Max matching leads (default 20, max 40)",
      },
    },
  },
};

const SEARCH_ACTIVITY_LOGS_DEF: AiToolDefinition = {
  name: "search_activity_logs",
  description:
    "Audit workspace activity logs (Supabase-first) by actor email/name, entity type (task, project, hr, worker, client, submission), action, date range, or keyword to trace who changed/created/approved/deleted what.",
  parameters: {
    type: "object",
    properties: {
      actor: {
        type: "string",
        description: "Optional actor email or name filter",
      },
      entity: {
        type: "string",
        description: "Optional entity type filter (task, project, hr, worker, client, submission, auth)",
      },
      action: {
        type: "string",
        description: "Optional action verb filter (created, updated, approved, rejected, completed, deleted)",
      },
      query: {
        type: "string",
        description: "Optional text search across log label, detail, or actor",
      },
      lastDays: {
        type: "number",
        description: "Optional rolling window of days",
      },
      fromDate: {
        type: "string",
        description: "Optional start date YYYY-MM-DD",
      },
      toDate: {
        type: "string",
        description: "Optional end date YYYY-MM-DD",
      },
      limit: {
        type: "number",
        description: "Max entries to return (default 25, max 50)",
      },
    },
  },
};

/** Returns strictly role-gated tool schemas so models never even see unauthorized tools. */
export function getAdminAiToolDefinitions(role: AdminRole): AiToolDefinition[] {
  if (role === "super_admin") {
    return [
      SEARCH_TASKS_DEF,
      GET_PROJECT_DETAILS_DEF,
      FIND_TEAM_MEMBERS_DEF,
      SEARCH_CLIENT_VAULT_DEF,
      GET_AM_WORKSPACE_OVERVIEW_DEF,
      GET_WORKER_DETAILS_HR_DEF,
      GET_HR_AND_PAYROLL_SUMMARY_DEF,
      GET_CLIENT_PORTALS_DEF,
      SEARCH_SUBMISSIONS_AND_LEADS_DEF,
      SEARCH_ACTIVITY_LOGS_DEF,
    ];
  }
  if (role === "ops_admin") {
    return [
      SEARCH_TASKS_DEF,
      GET_PROJECT_DETAILS_DEF,
      FIND_TEAM_MEMBERS_DEF,
      SEARCH_CLIENT_VAULT_DEF,
      GET_AM_WORKSPACE_OVERVIEW_DEF,
      GET_WORKER_DETAILS_OPS_DEF,
      GET_CLIENT_PORTALS_DEF,
    ];
  }
  // hr_admin: HR tools ONLY
  return [GET_WORKER_DETAILS_HR_DEF, GET_HR_AND_PAYROLL_SUMMARY_DEF];
}

/* ────────────────────── Normalization & Fuzzy Match Helpers ────────────────────── */

const normText = normalizeBilingualText;
const fuzzyIncludes = bilingualFuzzyMatch;

function strArg(args: Record<string, unknown>, key: string): string {
  return typeof args[key] === "string" ? args[key].trim() : "";
}

function boolArg(args: Record<string, unknown>, key: string): boolean {
  return args[key] === true;
}

function numArg(args: Record<string, unknown>, key: string, fallback: number): number {
  const n = Number(args[key]);
  return Number.isFinite(n) ? n : fallback;
}

function normalizeYmdArg(raw: string): string | null {
  const clean = raw.trim().slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(clean) ? clean : null;
}

function extractYmdPrefix(raw: string | undefined): string | null {
  if (!raw) return null;
  const clean = raw.trim().slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(clean) ? clean : null;
}

function getTaskCandidateDates(
  t: AdminToolTaskRecord,
  dateField: string,
): string[] {
  if (dateField === "due") {
    return t.dueDate ? [t.dueDate] : [];
  }
  if (dateField === "created") {
    return t.createdAtYmd ? [t.createdAtYmd] : [];
  }
  if (dateField === "updated") {
    const subDates = t.submissions.map((s) => extractYmdPrefix(s.submittedAt)).filter((d): d is string => Boolean(d));
    const editDates = t.edits.map((e) => extractYmdPrefix(e.at)).filter((d): d is string => Boolean(d));
    const list = [t.updatedAtYmd, ...subDates, ...editDates, t.completedAtYmd, t.createdAtYmd].filter(
      (d): d is string => Boolean(d),
    );
    return list.length > 0 ? list : t.activityYmd ? [t.activityYmd] : [];
  }
  if (dateField === "completed") {
    if (t.completedAtYmd) return [t.completedAtYmd];
    if (t.status === "completed" && t.activityYmd) return [t.activityYmd];
    return [];
  }
  // any_activity: completed tasks match ONLY their canonical completion date; open tasks match any recorded lifecycle date
  if (dateField === "any_activity" && t.status === "completed") {
    if (t.completedAtYmd) return [t.completedAtYmd];
    if (t.activityYmd) return [t.activityYmd];
    return t.dueDate ? [t.dueDate] : [];
  }
  const subDates = t.submissions.map((s) => extractYmdPrefix(s.submittedAt)).filter((d): d is string => Boolean(d));
  const editDates = t.edits.map((e) => extractYmdPrefix(e.at)).filter((d): d is string => Boolean(d));
  const realActivity = [
    t.completedAtYmd,
    t.updatedAtYmd,
    t.createdAtYmd,
    t.assignedAtYmd,
    ...subDates,
    ...editDates,
  ].filter((d): d is string => Boolean(d));
  if (realActivity.length > 0) return realActivity;
  return t.activityYmd ? [t.activityYmd] : t.dueDate ? [t.dueDate] : [];
}

function formatTaskForTool(t: AdminToolTaskRecord) {
  const unresolvedEdits = t.edits.filter((e) => !e.resolved);
  return {
    id: t.id,
    title: t.title,
    status: t.status,
    stageLabel:
      t.status === "assigned"
        ? "Assigned"
        : t.status === "in-progress"
          ? "In Progress"
          : t.status === "edit"
            ? "AM Edit"
            : t.status === "pending-approval"
              ? "Review by Sherif"
              : t.status === "completed"
                ? "Completed"
                : t.status,
    priority: t.priority,
    department: t.department,
    dueDate: t.dueDate,
    createdAt: t.createdAtYmd ?? null,
    updatedAt: t.updatedAtYmd ?? null,
    completedAt: t.completedAtYmd ?? null,
    activityDate: t.activityYmd ?? t.dueDate ?? null,
    projectId: t.projectId ?? null,
    projectName: t.projectName,
    assignees: t.assignedWorkerNames,
    assignedByName: t.assignedByName ?? null,
    assignedByEmail: t.assignedByEmail ?? null,
    description: t.description ? t.description.slice(0, 320) : "",
    briefItemsCount: t.briefItems.length,
    briefItems: t.briefItems.slice(0, 8),
    submissionsCount: t.submissions.length,
    submissions: t.submissions.slice(0, 6),
    returnedBySherif: t.returnedBySherif,
    unresolvedSherifEditsCount: unresolvedEdits.length,
    unresolvedSherifEdits: unresolvedEdits.slice(0, 8),
    rejectionReason: t.rejectionReason ?? null,
  };
}

function normalizeVaultDoc(
  doc: FirestoreDocRecord,
  projectNameById: Map<string, string>,
): ProjectVaultItem {
  const d = doc.data;
  // Extract projectId from data OR from path `projects/{projectId}/vaultItems/{itemId}`
  let projectId = typeof d.projectId === "string" ? d.projectId.trim() : "";
  if (!projectId && doc.path) {
    const m = doc.path.match(/(?:^|\/)projects\/([^/]+)\/vaultItems\//);
    if (m?.[1]) projectId = m[1];
  }
  const url = typeof d.url === "string" ? d.url.trim() : "";
  const rawPlatform = typeof d.platform === "string" ? d.platform.trim().toLowerCase() : "";
  const validPlatforms = new Set<VaultPlatform>([
    "canva",
    "drive",
    "figma",
    "notion",
    "loom",
    "social",
    "other",
  ]);
  const platform: VaultPlatform = validPlatforms.has(rawPlatform as VaultPlatform)
    ? (rawPlatform as VaultPlatform)
    : detectVaultPlatformFromUrl(url);

  const resolvedCat = resolveVaultCategory(
    typeof d.category === "string" ? d.category : "other",
    typeof d.categoryLabel === "string" ? d.categoryLabel : undefined,
  );
  const monthKey = typeof d.monthKey === "string" && d.monthKey.trim() ? d.monthKey.trim() : "evergreen";
  const monthLabel =
    typeof d.monthLabel === "string" && d.monthLabel.trim()
      ? d.monthLabel.trim()
      : formatVaultMonthLabel(monthKey);

  const editHistory = Array.isArray(d.editHistory) ? d.editHistory : [];

  return {
    id: doc.id,
    projectId,
    projectName:
      (typeof d.projectName === "string" && d.projectName.trim()) ||
      projectNameById.get(projectId) ||
      "Project",
    clientName: typeof d.clientName === "string" ? d.clientName.trim() : null,
    platform,
    platformLabel: typeof d.platformLabel === "string" ? d.platformLabel.trim() : null,
    category: resolvedCat.category,
    categoryLabel: resolvedCat.categoryLabel,
    monthKey,
    monthLabel,
    title: typeof d.title === "string" && d.title.trim() ? d.title.trim() : "Untitled Link",
    url,
    description: typeof d.description === "string" ? d.description.trim() : null,
    tags: Array.isArray(d.tags)
      ? d.tags.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
      : [],
    createdByUid: typeof d.createdByUid === "string" ? d.createdByUid : "",
    createdByEmail: typeof d.createdByEmail === "string" ? d.createdByEmail : "",
    createdByName: typeof d.createdByName === "string" ? d.createdByName : "Team",
    createdByRole: typeof d.createdByRole === "string" ? d.createdByRole : "member",
    updatedByUid: typeof d.updatedByUid === "string" ? d.updatedByUid : "",
    updatedByEmail: typeof d.updatedByEmail === "string" ? d.updatedByEmail : "",
    updatedByName: typeof d.updatedByName === "string" ? d.updatedByName : "Team",
    updatedByRole: typeof d.updatedByRole === "string" ? d.updatedByRole : "member",
    editHistory: editHistory as ProjectVaultItem["editHistory"],
  };
}

/**
 * Creates a per-request, strictly RBAC-enforced tool executor backed by `ctx.toolStore`
 * plus lazy cached Firestore queries (`vaultItems` collectionGroup & 7-day worker sessions).
 */
export function createAdminAiToolExecutor(
  ctx: AdminAiWorkspaceContext,
  firestore: ServerFirestoreClient | null,
  opts?: {
    supabase?: SupabaseClient | null;
    env?: SupabaseServerEnv;
    fetchImpl?: typeof fetch;
  },
): (name: string, args: Record<string, unknown>) => Promise<unknown> {
  const role = ctx.role;
  const canOps = role === "super_admin" || role === "ops_admin";
  const canHr = role === "super_admin" || role === "hr_admin";
  const store = ctx.toolStore;
  const projectNameById = new Map((store?.projects ?? []).map((p) => [p.id, p.name]));

  // Per-request cache for `workSessions` (used by period_attendance / period_payroll queries)
  let cachedWorkSessionsPromise: Promise<FirestoreDocRecord[]> | null = null;
  const loadWorkSessionsOnce = async (): Promise<FirestoreDocRecord[]> => {
    if (!canHr || !firestore) return [];
    if (!cachedWorkSessionsPromise) {
      cachedWorkSessionsPromise = firestore
        .queryCollection("workSessions", [])
        .catch(() => []);
    }
    return cachedWorkSessionsPromise;
  };

  // Per-request cache for `vaultItems` (Supabase Postgres index first, Firestore collectionGroup fallback)
  let cachedVaultPromise: Promise<ProjectVaultItem[]> | null = null;
  const loadVaultItemsOnce = async (): Promise<ProjectVaultItem[]> => {
    if (!canOps) return [];
    if (!cachedVaultPromise) {
      cachedVaultPromise = (async () => {
        const sbRes = await queryClientVaultIndex({
          supabase: opts?.supabase,
          env: opts?.env,
          fetchImpl: opts?.fetchImpl,
          limit: 300,
        }).catch(() => ({ configured: false, rows: null }));

        if (sbRes.rows && sbRes.rows.length > 0) {
          return sbRes.rows.map((row) => mapSupabaseVaultRow(row, projectNameById));
        }

        if (!firestore?.queryCollectionGroup) return [];
        const docs = await firestore.queryCollectionGroup("vaultItems").catch(() => []);
        return docs.map((d) => normalizeVaultDoc(d, projectNameById));
      })();
    }
    return cachedVaultPromise;
  };

  return async (name: string, args: Record<string, unknown>): Promise<unknown> => {
    /* ── 1. search_tasks (super_admin + ops_admin) ── */
    if (name === "search_tasks") {
      if (!canOps) {
        return { error: "Access denied: task tools are restricted to Operations and Super Admin." };
      }
      const allTasks = store?.tasks ?? [];
      const projectFilter = strArg(args, "projectName");
      const workerFilter = strArg(args, "workerName");
      const amFilter = strArg(args, "amEmail");
      const statusFilter = strArg(args, "status").toLowerCase();
      const onlySherifEdits = boolArg(args, "onlySherifEdits");
      const overdueOnly = boolArg(args, "overdueOnly");
      const queryText = strArg(args, "query");
      const lastDaysRaw = Number(args.lastDays);
      let fromDate = normalizeYmdArg(strArg(args, "fromDate"));
      let toDate = normalizeYmdArg(strArg(args, "toDate"));
      const dateField = strArg(args, "dateField") || "any_activity";
      const limit = Math.min(50, Math.max(1, numArg(args, "limit", 25)));

      if (Number.isFinite(lastDaysRaw) && lastDaysRaw >= 1) {
        const clampedDays = Math.min(365, Math.floor(lastDaysRaw));
        toDate = toDate ?? ctx.todayCairoYmd;
        fromDate = fromDate ?? shiftYmd(toDate, -(clampedDays - 1));
      } else if (!fromDate && !toDate && queryText) {
        const parsedRange = parseDateRangeFromText(queryText, ctx.todayCairoYmd);
        if (parsedRange) {
          fromDate = parsedRange.fromDate;
          toDate = parsedRange.toDate;
        }
      }
      if (fromDate && !toDate) toDate = ctx.todayCairoYmd;

      const matches = allTasks
        .filter((t) => {
          if (projectFilter) {
            const hitProj =
              t.projectId === projectFilter ||
              fuzzyIncludes(`${t.projectName} ${t.projectId ?? ""}`, projectFilter);
            if (!hitProj) return false;
          }
          if (workerFilter) {
            const hitWorker =
              t.assignedTo.includes(workerFilter) ||
              fuzzyIncludes(t.assignedWorkerNames.join(" "), workerFilter);
            if (!hitWorker) return false;
          }
          if (amFilter) {
            const hitAm = fuzzyIncludes(
              `${t.assignedByName ?? ""} ${t.assignedByEmail ?? ""}`,
              amFilter,
            );
            if (!hitAm) return false;
          }
          if (statusFilter) {
            if (statusFilter === "open") {
              if (t.status === "completed") return false;
            } else if (t.status !== statusFilter) {
              return false;
            }
          }
          if (onlySherifEdits) {
            const hasUnresolved = t.edits.some((e) => !e.resolved);
            if (!t.returnedBySherif && !hasUnresolved) return false;
          }
          if (overdueOnly) {
            if (t.status === "completed" || !t.dueDate || t.dueDate >= ctx.todayCairoYmd) {
              return false;
            }
          }
          if (fromDate || toDate) {
            const dates = getTaskCandidateDates(t, dateField);
            if (dates.length === 0) return false;
            const hitDate = dates.some((d) => (!fromDate || d >= fromDate) && (!toDate || d <= toDate));
            if (!hitDate) return false;
          }
          if (queryText) {
            // If queryText was purely a date phrase like "آخر 10 أيام", don't require the words "10 أيام" in task descriptions
            const parsedDateOnly = parseDateRangeFromText(queryText, ctx.todayCairoYmd);
            const nonDateWords = queryText
              .replace(/\b(?:last|past|within|recent|this|month|week|today|yesterday|days?)\b/gi, " ")
              .replace(/(?:آخر|اخر|خلال|النهارده|امبارح|اسبوع|اسبوعين|شهر|أيام|ايام|يوم|تيم|\d+|[٠-٩]+)/g, " ")
              .trim();
            if (!parsedDateOnly || nonDateWords.length >= 2) {
              const effectiveQuery = parsedDateOnly ? nonDateWords : queryText;
              const blob = [
                t.title,
                t.description,
                t.projectName,
                t.department,
                t.assignedWorkerNames.join(" "),
                t.assignedByName ?? "",
                ...t.briefItems.map((b) => `${b.title} ${b.description ?? ""}`),
                ...t.submissions.map((s) => `${s.title} ${s.note ?? ""}`),
                ...t.edits.map((e) => `${e.fileName ?? ""} ${e.note}`),
                t.rejectionReason ?? "",
              ].join(" ");
              if (effectiveQuery && !fuzzyIncludes(blob, effectiveQuery)) return false;
            }
          }
          return true;
        })
        .sort((a, b) => {
          const da = a.activityYmd ?? a.dueDate ?? "0000-00-00";
          const db = b.activityYmd ?? b.dueDate ?? "0000-00-00";
          return db.localeCompare(da);
        });

      const projectCounts = new Map<string, { projectName: string; count: number; completed: number; open: number }>();
      const workerCounts = new Map<string, { workerName: string; count: number; completed: number; open: number }>();
      for (const t of matches) {
        const pEntry = projectCounts.get(t.projectName) ?? { projectName: t.projectName, count: 0, completed: 0, open: 0 };
        pEntry.count += 1;
        if (t.status === "completed") pEntry.completed += 1;
        else pEntry.open += 1;
        projectCounts.set(t.projectName, pEntry);

        for (const wName of t.assignedWorkerNames.length > 0 ? t.assignedWorkerNames : ["Unassigned"]) {
          const wEntry = workerCounts.get(wName) ?? { workerName: wName, count: 0, completed: 0, open: 0 };
          wEntry.count += 1;
          if (t.status === "completed") wEntry.completed += 1;
          else wEntry.open += 1;
          workerCounts.set(wName, wEntry);
        }
      }

      return {
        dateRange: fromDate || toDate ? { fromDate: fromDate ?? null, toDate: toDate ?? null, dateField } : null,
        totalMatched: matches.length,
        returned: Math.min(matches.length, limit),
        summaryByProject: Array.from(projectCounts.values()).sort((a, b) => b.count - a.count),
        summaryByWorker: Array.from(workerCounts.values()).sort((a, b) => b.count - a.count),
        tasks: matches.slice(0, limit).map(formatTaskForTool),
      };
    }

    /* ── 1b. find_team_members (super_admin + ops_admin — role/specialty/bilingual lookup) ── */
    if (name === "find_team_members") {
      if (!canOps) {
        return { error: "Access denied: team member specialty search is restricted to Operations and Super Admin." };
      }
      const roster = store?.approvedRoster ?? [];
      const roleQuery = strArg(args, "roleOrSpecialty");
      const nameQuery = strArg(args, "nameOrQuery");
      const deptFilter = strArg(args, "department").toLowerCase();
      const requestedRoles = matchRoleKeywords(`${roleQuery} ${nameQuery}`);

      // Guard against client-project vs staff name confusion (e.g. "Mohamed Foad barber" project)
      const clientProjectConflicts = nameQuery
        ? (store?.projects ?? [])
            .filter((p) => fuzzyIncludes(`${p.name} ${p.clientName}`, nameQuery))
            .map((p) => p.name)
        : [];

      const matchedWorkers = roster.filter((w) => {
        if (deptFilter && w.department.toLowerCase() !== deptFilter) return false;
        const nameHit = !nameQuery || fuzzyIncludes(`${w.name} ${w.emailPrefix ?? ""}`, nameQuery);
        const roleHit =
          !roleQuery ||
          workerHasRequestedRole(w, requestedRoles) ||
          fuzzyIncludes(`${w.role} ${w.department} ${(w.specialties ?? []).join(" ")}`, roleQuery);
        return nameHit && roleHit;
      });

      return {
        matchedCount: matchedWorkers.length,
        requestedRoles: requestedRoles.map((r) => r.canonicalRole),
        workers: matchedWorkers.map((w) => ({
          id: w.id,
          name: w.name,
          department: w.department,
          role: w.role,
          specialties: w.specialties ?? [],
        })),
        ...(clientProjectConflicts.length > 0 && matchedWorkers.length === 0
          ? {
              clientProjectWarning: `"${nameQuery}" matched client project(s) (${clientProjectConflicts.join(", ")}) — NOT an approved team member. Pick an actual member from availableSpecialists below.`,
              availableSpecialists: roster
                .filter((w) => requestedRoles.length === 0 || workerHasRequestedRole(w, requestedRoles))
                .slice(0, 15)
                .map((w) => ({
                  id: w.id,
                  name: w.name,
                  department: w.department,
                  role: w.role,
                  specialties: w.specialties ?? [],
                })),
            }
          : {}),
      };
    }

    /* ── 2. get_project_details (super_admin + ops_admin) ── */
    if (name === "get_project_details") {
      if (!canOps) {
        return { error: "Access denied: project tools are restricted to Operations and Super Admin." };
      }
      const q = strArg(args, "projectIdOrName");
      const projects = store?.projects ?? [];
      const proj =
        projects.find((p) => p.id === q) ??
        projects.find((p) => normText(p.name) === normText(q)) ??
        projects.find((p) => fuzzyIncludes(`${p.name} ${p.clientName} ${p.id}`, q));

      if (!proj) {
        return {
          found: false,
          message: `No project matched "${q}".`,
          availableProjects: projects.slice(0, 25).map((p) => ({ id: p.id, name: p.name, client: p.clientName })),
        };
      }

      const projTasks = (store?.tasks ?? []).filter(
        (t) => t.projectId === proj.id || normText(t.projectName) === normText(proj.name),
      );
      const stageCounts = {
        assigned: 0,
        "in-progress": 0,
        edit: 0,
        "pending-approval": 0,
        completed: 0,
      };
      for (const t of projTasks) {
        if (t.status in stageCounts) {
          stageCounts[t.status as keyof typeof stageCounts] += 1;
        }
      }

      const allVault = await loadVaultItemsOnce();
      const projVault = allVault.filter(
        (v) => v.projectId === proj.id || normText(v.projectName) === normText(proj.name),
      );

      return {
        found: true,
        project: {
          id: proj.id,
          name: proj.name,
          clientName: proj.clientName,
          status: proj.status,
          description: proj.description,
          accountManagers: proj.accountManagerNames,
          accountManagerEmails: proj.accountManagerEmails,
          ...(proj.inMyWorkspace !== undefined ? { inMyWorkspace: proj.inMyWorkspace } : {}),
        },
        stageCounts,
        totalTasks: projTasks.length,
        tasks: projTasks.slice(0, 25).map(formatTaskForTool),
        vaultItemsCount: projVault.length,
        vaultItems: projVault.slice(0, 30).map((v) => ({
          id: v.id,
          title: v.title,
          url: v.url,
          platform: getVaultPlatformDisplayLabel(v.platform, v.platformLabel),
          categoryLabel: v.categoryLabel,
          monthLabel: v.monthLabel,
          description: v.description ?? "",
          createdByName: v.createdByName,
          updatedByName: v.updatedByName,
          editHistoryCount: v.editHistory?.length ?? 0,
        })),
      };
    }

    /* ── 3. search_client_vault (super_admin + ops_admin) ── */
    if (name === "search_client_vault") {
      if (!canOps) {
        return { error: "Access denied: Client Data Vault is restricted to Operations and Super Admin." };
      }
      const allVault = await loadVaultItemsOnce();
      const projectFilter = strArg(args, "projectName");
      const platformFilter = strArg(args, "platform").toLowerCase();
      const categoryFilter = strArg(args, "category");
      const monthFilter = strArg(args, "month");
      const queryText = strArg(args, "query");

      let scoped = allVault;
      const extraQueryParts: string[] = [];
      if (projectFilter) {
        const directProjMatches = scoped.filter(
          (v) =>
            v.projectId === projectFilter ||
            fuzzyIncludes(`${v.projectName} ${v.clientName ?? ""}`, projectFilter),
        );
        if (directProjMatches.length > 0) {
          scoped = directProjMatches;
        } else {
          extraQueryParts.push(projectFilter);
        }
      }
      if (monthFilter) {
        const directMonthMatches = scoped.filter((v) =>
          fuzzyIncludes(`${v.monthKey} ${v.monthLabel}`, monthFilter),
        );
        if (directMonthMatches.length > 0) {
          scoped = directMonthMatches;
        } else {
          // Let smartSearchVaultItems bilingual month synonyms handle Arabic/English month names (e.g. نوفمبر / November)
          extraQueryParts.push(monthFilter);
        }
      }

      const exactCategorySlug =
        categoryFilter && scoped.some((v) => v.category === categoryFilter.toLowerCase())
          ? categoryFilter.toLowerCase()
          : "all";

      const validPlatformSet = new Set<VaultPlatform>([
        "canva",
        "drive",
        "figma",
        "notion",
        "loom",
        "social",
        "other",
      ]);
      const validPlatform: VaultPlatform | "all" = validPlatformSet.has(
        platformFilter as VaultPlatform,
      )
        ? (platformFilter as VaultPlatform)
        : "all";

      const combinedQuery = [
        queryText,
        categoryFilter && exactCategorySlug === "all" ? categoryFilter : "",
        platformFilter && validPlatform === "all" ? platformFilter : "",
        ...extraQueryParts,
      ]
        .filter(Boolean)
        .join(" ");

      const ranked = smartSearchVaultItems(scoped, combinedQuery, {
        platform: validPlatform,
        category: exactCategorySlug,
      });

      return {
        totalVaultItemsInStudio: allVault.length,
        totalMatched: ranked.length,
        items: ranked.slice(0, 20).map(({ item, score }) => ({
          id: item.id,
          title: item.title,
          url: item.url,
          projectId: item.projectId,
          projectName: item.projectName,
          platform: getVaultPlatformDisplayLabel(item.platform, item.platformLabel),
          categoryLabel: item.categoryLabel,
          monthLabel: item.monthLabel,
          description: item.description ?? "",
          tags: item.tags ?? [],
          createdByName: item.createdByName,
          updatedByName: item.updatedByName,
          editHistoryCount: item.editHistory?.length ?? 0,
          matchScore: score,
        })),
      };
    }

    /* ── 4. get_am_workspace_overview (super_admin + ops_admin) ── */
    if (name === "get_am_workspace_overview") {
      if (!canOps) {
        return { error: "Access denied: Account Manager workspaces are restricted to Operations and Super Admin." };
      }
      const amFilter = strArg(args, "amEmailOrName");
      const isSharedOnly = /\bshared\b|مشترك|الاتنين/i.test(amFilter);

      const accounts = (store?.workspaceAccounts ?? []).filter((a) => {
        if (!amFilter || isSharedOnly) return true;
        return fuzzyIncludes(`${a.ownerName} ${a.ownerEmail} ${a.name}`, amFilter);
      });
      const projects = (store?.projects ?? []).filter((p) => {
        if (!amFilter) return true;
        if (isSharedOnly) return p.accountManagerEmails.length >= 2;
        return fuzzyIncludes(
          `${p.accountManagerNames.join(" ")} ${p.accountManagerEmails.join(" ")} ${p.name}`,
          amFilter,
        );
      });
      const tasks = (store?.tasks ?? []).filter((t) => {
        if (!amFilter || isSharedOnly) return true;
        return fuzzyIncludes(`${t.assignedByName ?? ""} ${t.assignedByEmail ?? ""}`, amFilter);
      });

      const byAssigner: Record<string, { total: number; open: number; edit: number; review: number; completed: number }> = {};
      for (const t of tasks) {
        const key = t.assignedByName || t.assignedByEmail || "Unattributed";
        if (!byAssigner[key]) {
          byAssigner[key] = { total: 0, open: 0, edit: 0, review: 0, completed: 0 };
        }
        byAssigner[key].total += 1;
        if (t.status === "completed") byAssigner[key].completed += 1;
        else {
          byAssigner[key].open += 1;
          if (t.status === "edit") byAssigner[key].edit += 1;
          if (t.status === "pending-approval") byAssigner[key].review += 1;
        }
      }

      return {
        roleScope: role,
        filter: amFilter || "all",
        accountsCount: accounts.length,
        accounts: accounts.slice(0, 25).map((a) => ({
          id: a.id,
          name: a.name,
          ownerName: a.ownerName,
          ownerEmail: a.ownerEmail,
          status: a.status,
          priority: a.priority,
          linkedProjectsCount: a.linkedProjectIds.length,
        })),
        projectsCount: projects.length,
        projects: projects.slice(0, 25).map((p) => ({
          id: p.id,
          name: p.name,
          clientName: p.clientName,
          status: p.status,
          accountManagers: p.accountManagerNames,
          shared: p.accountManagerEmails.length >= 2,
        })),
        sharedAccounts: role === "super_admin" ? (ctx.ops?.sharedAccounts ?? []) : [],
        whoAssignedWhat: byAssigner,
      };
    }

    /* ── 5. get_worker_details (RBAC-differentiated!) ── */
    if (name === "get_worker_details") {
      const q = strArg(args, "workerNameOrId");

      // ops_admin: STRICTLY non-sensitive directory + THIS AM's task load ONLY!
      if (role === "ops_admin") {
        const roster = store?.approvedRoster ?? [];
        const requestedRoles = matchRoleKeywords(q);
        const match =
          roster.find((w) => w.id === q) ??
          roster.find((w) => normText(w.name) === normText(q)) ??
          roster.find((w) => fuzzyIncludes(`${w.name} ${w.emailPrefix ?? ""} ${w.department}`, q)) ??
          (requestedRoles.length > 0 ? roster.find((w) => workerHasRequestedRole(w, requestedRoles)) : undefined);

        if (!match) {
          return {
            found: false,
            message: `No approved team member matched "${q}".`,
            roster: roster.slice(0, 60).map((w) => ({
              id: w.id,
              name: w.name,
              department: w.department,
              role: w.role,
              specialties: w.specialties ?? [],
            })),
          };
        }

        const workerTasks = (store?.tasks ?? []).filter(
          (t) =>
            t.assignedTo.includes(match.id) ||
            t.assignedWorkerNames.some((n) => normText(n) === normText(match.name)),
        );

        return {
          found: true,
          scopeNote: "ops_admin non-sensitive view (task workload only; HR/attendance/pay hidden)",
          worker: {
            id: match.id,
            name: match.name,
            department: match.department,
            role: match.role,
            specialties: match.specialties ?? [],
          },
          taskLoad: {
            total: workerTasks.length,
            open: workerTasks.filter((t) => t.status !== "completed").length,
            inProgress: workerTasks.filter((t) => t.status === "in-progress").length,
            amEdit: workerTasks.filter((t) => t.status === "edit").length,
            reviewBySherif: workerTasks.filter((t) => t.status === "pending-approval").length,
            completed: workerTasks.filter((t) => t.status === "completed").length,
          },
          tasks: workerTasks.slice(0, 15).map(formatTaskForTool),
        };
      }

      // super_admin + hr_admin: full HR profile + lazy 7-day workSessions + exceptions + reimbursements
      const hrWorkers = store?.hrWorkers ?? [];
      const roster = store?.approvedRoster ?? [];
      const requestedRoles = matchRoleKeywords(q);
      const rosterRoleMatch =
        requestedRoles.length > 0 ? roster.find((w) => workerHasRequestedRole(w, requestedRoles)) : undefined;
      const match =
        hrWorkers.find((w) => w.id === q) ??
        hrWorkers.find((w) => normText(w.name) === normText(q)) ??
        hrWorkers.find((w) => fuzzyIncludes(`${w.name} ${w.email} ${w.department}`, q)) ??
        (rosterRoleMatch ? hrWorkers.find((w) => w.id === rosterRoleMatch.id) : undefined);

      if (!match) {
        return {
          found: false,
          message: `No worker matched "${q}".`,
          availableWorkers: hrWorkers.slice(0, 60).map((w) => ({
            id: w.id,
            name: w.name,
            department: w.department,
            status: w.status,
          })),
        };
      }

      const todaySession = (store?.hrTodaySessions ?? []).find((s) => s.workerId === match.id) ?? null;

      // Lazy-load workSessions using a SINGLE filter (workerId == match.id -> index-free!)
      const customLastDays = Number(args.lastDays);
      let sessFrom = normalizeYmdArg(strArg(args, "fromDate"));
      let sessTo = normalizeYmdArg(strArg(args, "toDate"));
      if (!sessFrom && !sessTo && Number.isFinite(customLastDays) && customLastDays >= 1) {
        const clamped = Math.min(365, Math.floor(customLastDays));
        sessTo = ctx.todayCairoYmd;
        sessFrom = shiftYmd(sessTo, -(clamped - 1));
      }
      const cutoffStart = sessFrom ?? addDaysToYmd(ctx.todayCairoYmd, -7);
      const cutoffEnd = sessTo ?? ctx.todayCairoYmd;
      let recentSessions7d: Array<{
        date: string;
        clockIn: string;
        hours: number;
        isActive: boolean;
        currentTaskTitle?: string;
      }> = [];

      if (firestore) {
        try {
          const rawSess = await firestore.queryCollection("workSessions", [
            { field: "workerId", op: "EQUAL", value: match.id },
          ]);
          const stdHours = store?.hrSettingsMerged?.standardHours || 8;
          recentSessions7d = rawSess
            .filter((s) => {
              const d = typeof s.data.date === "string" ? s.data.date.slice(0, 10) : "";
              return d >= cutoffStart && d <= cutoffEnd;
            })
            .map((s) => {
              const sLike = { id: s.id, ...s.data } as SessionLike;
              const startMs = toMillisSafe(sLike.startTime) ?? toMillisSafe(sLike.loginTime);
              const ms = effectiveSessionWorkMs(sLike, Date.now(), { standardHours: stdHours });
              return {
                date: String(s.data.date || "").slice(0, 10),
                clockIn: startMs ? formatCairoTime(startMs) : "—",
                hours: Math.round((ms / 3_600_000) * 10) / 10,
                isActive: s.data.isActive === true,
                ...(typeof s.data.currentTaskTitle === "string" && s.data.currentTaskTitle.trim()
                  ? { currentTaskTitle: s.data.currentTaskTitle.trim().slice(0, 100) }
                  : {}),
              };
            })
            .sort((a, b) => b.date.localeCompare(a.date))
            .slice(0, 40);
        } catch {
          recentSessions7d = [];
        }
      }

      const workerExceptions = (store?.hrExceptions ?? []).filter((e) => e.workerId === match.id);
      const workerReimbursements = (store?.hrReimbursements ?? []).filter((r) => r.workerId === match.id);
      const workerPenalties = (store?.hrPenalties ?? []).filter((p) => p.workerId === match.id);
      const workerAdjustments = (store?.hrPayrollAdjustments ?? []).filter((a) => a.workerId === match.id);

      const response: Record<string, unknown> = {
        found: true,
        worker: match,
        todayShift: todaySession,
        recent7dSessions: recentSessions7d,
        recent7dTotalHours:
          Math.round(recentSessions7d.reduce((sum, s) => sum + s.hours, 0) * 10) / 10,
        exceptions: workerExceptions.slice(0, 15),
        reimbursements: workerReimbursements.slice(0, 10),
        penalties: workerPenalties.slice(0, 10),
        payrollAdjustments: workerAdjustments.slice(0, 10),
      };

      // Only super_admin sees Ops tasks alongside HR profile (hr_admin strictly never sees ops tasks)
      if (role === "super_admin") {
        const workerTasks = (store?.tasks ?? []).filter(
          (t) =>
            t.assignedTo.includes(match.id) ||
            t.assignedWorkerNames.some((n) => normText(n) === normText(match.name)),
        );
        response.tasksCount = workerTasks.length;
        response.tasks = workerTasks.slice(0, 15).map(formatTaskForTool);
      }

      return response;
    }

    /* ── 6. get_hr_and_payroll_summary (super_admin + hr_admin ONLY!) ── */
    if (name === "get_hr_and_payroll_summary") {
      if (!canHr) {
        return {
          error: "Access denied: HR & Payroll summary tools are strictly restricted to HR Admin and Super Admin.",
        };
      }
      const rawScope = strArg(args, "scope") || "today_attendance";
      const lastDaysArg = Number(args.lastDays);
      let fromDate = normalizeYmdArg(strArg(args, "fromDate"));
      let toDate = normalizeYmdArg(strArg(args, "toDate"));
      if (Number.isFinite(lastDaysArg) && lastDaysArg >= 1 && !fromDate && !toDate) {
        const clamped = Math.min(365, Math.floor(lastDaysArg));
        toDate = ctx.todayCairoYmd;
        fromDate = shiftYmd(toDate, -(clamped - 1));
      }
      if (fromDate && !toDate) toDate = ctx.todayCairoYmd;
      if (!fromDate && toDate) fromDate = shiftYmd(toDate, -29);
      const hasExplicitPeriod = Boolean(fromDate && toDate);
      const effectiveScope =
        rawScope === "today_attendance" && hasExplicitPeriod && fromDate !== ctx.todayCairoYmd
          ? "period_attendance"
          : rawScope;

      if (effectiveScope === "period_attendance" || effectiveScope === "period_payroll") {
        const periodFrom = fromDate ?? shiftYmd(ctx.todayCairoYmd, -29);
        const periodTo = toDate ?? ctx.todayCairoYmd;
        const [aYmd, bYmd] = periodFrom <= periodTo ? [periodFrom, periodTo] : [periodTo, periodFrom];
        const rangeStart = new Date(cairoStartOfDayMs(aYmd));
        const rangeEnd = new Date(cairoEndOfDayMs(bYmd));
        const settings: HrSettings = {
          ...DEFAULT_HR_SETTINGS,
          ...(store?.hrSettingsMerged ?? {}),
        };

        const rawSessions = await loadWorkSessionsOnce();
        const allSessions: SessionForHr[] = [];
        for (const s of rawSessions) {
          if (isVerifiedAdminStaffSession(s.data)) continue;
          const totalWorkTime =
            typeof s.data.totalWorkTime === "number" && Number.isFinite(s.data.totalWorkTime)
              ? s.data.totalWorkTime
              : typeof s.data.workedMinutes === "number" && Number.isFinite(s.data.workedMinutes)
                ? Math.max(0, s.data.workedMinutes * 60_000)
                : undefined;
          allSessions.push({
            id: s.id,
            ...(s.data as Record<string, unknown>),
            ...(totalWorkTime !== undefined ? { totalWorkTime } : {}),
          } as SessionForHr);
        }

        const workerFilter = strArg(args, "workerNameOrId");
        const approvedWorkers = (store?.hrWorkers ?? [])
          .filter((w) => !w.status || w.status === "approved")
          .filter((w) => {
            if (!workerFilter) return true;
            return (
              w.id === workerFilter ||
              fuzzyIncludes(`${w.name} ${w.email} ${w.department}`, workerFilter)
            );
          });

        const approvedOtByWorker = new Map<string, ApprovedOvertimeItem[]>();
        const leaveByWorker = new Map<string, { paid: number; unpaid: number }>();
        const exceptionsCountByWorker = new Map<string, number>();
        for (const ex of store?.hrExceptions ?? []) {
          if (ex.date < aYmd || ex.date > bYmd) continue;
          exceptionsCountByWorker.set(ex.workerId, (exceptionsCountByWorker.get(ex.workerId) ?? 0) + 1);
          if (ex.status !== "approved") continue;
          if (ex.type === "overtime" && (ex.minutes ?? 0) > 0) {
            const list = approvedOtByWorker.get(ex.workerId) ?? [];
            list.push({ date: ex.date, minutes: ex.minutes! });
            approvedOtByWorker.set(ex.workerId, list);
          } else if (ex.type === "annual_leave" || ex.type === "sick_leave" || ex.type === "emergency_leave") {
            const cur = leaveByWorker.get(ex.workerId) ?? { paid: 0, unpaid: 0 };
            cur.paid += ex.leaveDays ?? 1;
            leaveByWorker.set(ex.workerId, cur);
          } else if (ex.type === "unpaid_leave") {
            const cur = leaveByWorker.get(ex.workerId) ?? { paid: 0, unpaid: 0 };
            cur.unpaid += ex.leaveDays ?? 1;
            leaveByWorker.set(ex.workerId, cur);
          }
        }

        const reimbByWorker = new Map<string, { count: number; amount: number }>();
        for (const r of store?.hrReimbursements ?? []) {
          if (r.date && (r.date < aYmd || r.date > bYmd)) continue;
          const cur = reimbByWorker.get(r.workerId) ?? { count: 0, amount: 0 };
          cur.count += 1;
          cur.amount += r.amount || 0;
          reimbByWorker.set(r.workerId, cur);
        }

        const penaltiesByWorker = new Map<string, { count: number; amount: number }>();
        for (const p of store?.hrPenalties ?? []) {
          if (p.date && (p.date < aYmd || p.date > bYmd)) continue;
          const cur = penaltiesByWorker.get(p.workerId) ?? { count: 0, amount: 0 };
          cur.count += 1;
          cur.amount += p.amount || 0;
          penaltiesByWorker.set(p.workerId, cur);
        }

        const adjustmentsByWorker = new Map<string, PayrollAdjustment[]>();
        for (const a of store?.hrPayrollAdjustments ?? []) {
          const list = adjustmentsByWorker.get(a.workerId) ?? [];
          list.push({
            id: a.id,
            workerId: a.workerId,
            type: a.type as PayrollAdjustment["type"],
            amount: a.amount,
            date: a.date,
            reason: a.reason,
          });
          adjustmentsByWorker.set(a.workerId, list);
        }

        let totalWorkdaysLogged = 0;
        let totalHours = 0;
        let totalOnTimeDays = 0;
        let totalLateArrivals = 0;
        let totalApprovedOtMins = 0;
        let totalNetPayrollEgp = 0;
        let totalDeductionsEgp = 0;

        const byWorker = approvedWorkers.map((w) => {
          const ws = workerSessionsInRange(allSessions, w.id, rangeStart, rangeEnd);
          const daySet = new Set<string>();
          let hoursSum = 0;
          let onTimeDays = 0;
          let lateDays = 0;
          for (const s of ws) {
            const dKey = sessionDateYmd(s);
            if (dKey) daySet.add(dKey);
            const pol = calculateAttendancePolicy(s, settings);
            hoursSum += pol.totalHours;
            if (pol.attendanceStatus === "on-time") onTimeDays += 1;
            else if (pol.isLate) lateDays += 1;
          }

          const otItems = approvedOtByWorker.get(w.id) ?? [];
          const otMins = otItems.reduce((acc, o) => acc + o.minutes, 0);
          const leaves = leaveByWorker.get(w.id) ?? { paid: 0, unpaid: 0 };
          const reimb = reimbByWorker.get(w.id) ?? { count: 0, amount: 0 };
          const pen = penaltiesByWorker.get(w.id) ?? { count: 0, amount: 0 };
          const exCount = exceptionsCountByWorker.get(w.id) ?? 0;

          const daysWorked = daySet.size;
          const roundedHours = Math.round(hoursSum * 10) / 10;
          const otHours = Math.round((otMins / 60) * 10) / 10;

          totalWorkdaysLogged += daysWorked;
          totalHours += hoursSum;
          totalOnTimeDays += onTimeDays;
          totalLateArrivals += lateDays;
          totalApprovedOtMins += otMins;

          const row: Record<string, unknown> = {
            workerId: w.id,
            name: w.name,
            department: w.department,
            daysWorked,
            totalHours: roundedHours,
            onTimeDays,
            lateDays,
            approvedOvertimeHours: otHours,
            paidLeaveDays: leaves.paid,
            unpaidLeaveDays: leaves.unpaid,
            exceptionsCount: exCount,
            penaltiesCount: pen.count,
            reimbursementsCount: reimb.count,
            reimbursementsEgp: Math.round(reimb.amount),
          };

          if (effectiveScope === "period_payroll") {
            const hourlyRate =
              w.hourlyRate > 0
                ? w.hourlyRate
                : w.expectedSalary > 0
                  ? w.expectedSalary / (22 * (settings.standardHours || 8))
                  : settings.defaultHourlyRate;
            const pay = computePayrollForWorker(ws, hourlyRate, rangeStart, rangeEnd, {
              weekendDays: settings.weekendDays,
              holidays: [],
              settings,
              adjustments: adjustmentsByWorker.get(w.id) ?? [],
              approvedOvertime: otItems,
              workerStartDate: w.systemStartDate || w.hireDate || null,
              approvedLeaveDays: leaves.paid + leaves.unpaid,
              paidLeaveDays: leaves.paid,
              unpaidLeaveDays: leaves.unpaid,
              capAtToday: true,
            });
            const deductionsEgp = Math.round(
              pay.absencePenalty + pay.totalLatePenaltyEgp + pay.manualDeductions + pay.salaryAdvances,
            );
            const netPayableEgp = Math.round(pay.netPayable);
            totalNetPayrollEgp += netPayableEgp;
            totalDeductionsEgp += deductionsEgp;
            row.overtimePayEgp = Math.round(pay.overtimePay);
            row.deductionsEgp = deductionsEgp;
            row.netPayableEgp = netPayableEgp;
          }

          return row;
        });

        byWorker.sort((a, b) => Number(b.totalHours) - Number(a.totalHours));
        const workersWithAttendance = byWorker.filter((w) => Number(w.daysWorked) > 0);
        const workersWithoutAttendance = byWorker
          .filter((w) => Number(w.daysWorked) === 0)
          .map((w) => String(w.name));

        return {
          scope: effectiveScope,
          period: { fromDate: aYmd, toDate: bYmd },
          summary: {
            approvedStaffCount: approvedWorkers.length,
            workersWithAttendanceCount: workersWithAttendance.length,
            workersWithoutAttendance,
            totalWorkdaysLogged,
            totalHours: Math.round(totalHours * 10) / 10,
            totalOnTimeDays,
            totalLateArrivals,
            totalApprovedOvertimeHours: Math.round((totalApprovedOtMins / 60) * 10) / 10,
            ...(effectiveScope === "period_payroll"
              ? { totalNetPayrollEgp, totalDeductionsEgp }
              : {}),
          },
          byWorker,
        };
      }

      if (effectiveScope === "today_attendance") {
        const sessions = store?.hrTodaySessions ?? [];
        return {
          dateCairo: ctx.todayCairoYmd,
          approvedWorkersCount: ctx.hr?.approvedWorkersCount ?? 0,
          clockedInTodayCount: sessions.length,
          activeNow: sessions.filter((s) => s.isActive),
          lateToday: sessions.filter((s) => s.late),
          idleNow: sessions.filter((s) => s.idle),
          allTodaySessions: sessions,
        };
      }

      if (effectiveScope === "pending_queue") {
        const pendingWorkers = (store?.hrWorkers ?? []).filter((w) => w.status === "pending");
        const pendingExceptions = (store?.hrExceptions ?? []).filter((e) => e.status === "pending");
        const pendingReimbursements = (store?.hrReimbursements ?? []).filter(
          (r) => r.stage === "pre_approval" || r.stage === "review",
        );
        return {
          pendingWorkersCount: pendingWorkers.length,
          pendingWorkers,
          pendingExceptionsCount: pendingExceptions.length,
          pendingExceptions,
          pendingReimbursementsCount: pendingReimbursements.length,
          pendingReimbursements,
        };
      }

      if (effectiveScope === "penalties_and_adjustments") {
        return {
          penaltiesCount: (store?.hrPenalties ?? []).length,
          penalties: (store?.hrPenalties ?? []).slice(0, 30),
          payrollAdjustmentsCount: (store?.hrPayrollAdjustments ?? []).length,
          payrollAdjustments: (store?.hrPayrollAdjustments ?? []).slice(0, 30),
        };
      }

      // policy_2026
      return {
        hrSettings: ctx.hr?.hrSettings ?? null,
        policySummary: ctx.hr?.policySummary ?? "",
      };
    }

    /* ── 7. get_client_portals (super_admin + ops_admin) ── */
    if (name === "get_client_portals") {
      if (!canOps) {
        return { error: "Access denied: Client Portals are restricted to Operations and Super Admin." };
      }
      const filterText = strArg(args, "clientOrPortalName");
      const statusFilter = strArg(args, "statusFilter").toLowerCase() || "all";

      let portalsMap: Record<string, ClientRolloutPortal> = {
        [ARC_DEFAULT_PORTAL.id]: ARC_DEFAULT_PORTAL,
      };
      if (firestore) {
        const docSnap = await firestore.getDocument("settings/client_portals_v1").catch(() => null);
        const rawPortals = docSnap?.data?.portals as Record<string, ClientRolloutPortal> | undefined;
        if (rawPortals && typeof rawPortals === "object") {
          portalsMap = { ...portalsMap, ...rawPortals };
        }
      }

      let portals = Object.values(portalsMap);
      if (filterText) {
        portals = portals.filter((p) =>
          fuzzyIncludes(`${p.id} ${p.clientCode} ${p.clientName} ${p.projectTitle}`, filterText),
        );
      }

      return {
        totalPortals: portals.length,
        portals: portals.slice(0, 12).map((p) => {
          const feed = Array.isArray(p.feedCalendar) ? p.feedCalendar : [];
          const milestones = Array.isArray(p.milestones) ? p.milestones : [];
          const stories = Array.isArray(p.dailyStories) ? p.dailyStories : [];
          const campaigns = Array.isArray(p.paidCampaigns) ? p.paidCampaigns : [];

          const matchesStatus = (s: string) => {
            if (statusFilter === "all") return true;
            const clean = s.toLowerCase();
            if (statusFilter === "revision_requested") return clean.includes("revision");
            if (statusFilter === "ready_for_review") return clean.includes("review") || clean.includes("wait");
            if (statusFilter === "approved") return clean === "approved" || clean === "done" || clean === "published";
            if (statusFilter === "delayed") return clean.includes("delay");
            return true;
          };

          const filteredPosts = feed
            .filter((item) => matchesStatus(item.publishStatus))
            .slice(0, 15)
            .map((item) => ({
              id: item.id,
              cycle: item.cycle,
              contentName: item.contentName,
              topicTitle: item.topicTitle || "",
              publishDate: item.publishDate,
              status: item.publishStatus,
              clientComment: item.clientComment || null,
            }));

          const filteredMilestones = milestones
            .filter((m) => matchesStatus(m.status))
            .slice(0, 12)
            .map((m) => ({
              id: m.id,
              cycle: m.cycle,
              milestone: m.milestone,
              status: m.status,
              owner: m.owner,
              endDate: m.endDate,
              clientComment: m.clientComment || null,
            }));

          return {
            id: p.id,
            clientCode: p.clientCode,
            clientName: p.clientName,
            projectTitle: p.projectTitle,
            accountManagerName: p.accountManagerName || null,
            contractSigned: Boolean(p.contractSigned),
            feedSummary: {
              total: feed.length,
              approvedOrPublished: feed.filter((x) => x.publishStatus === "Approved" || x.publishStatus === "Published" || x.publishStatus === "Scheduled").length,
              readyForReview: feed.filter((x) => x.publishStatus === "Ready for Review").length,
              revisionRequested: feed.filter((x) => x.publishStatus === "Revision Requested").length,
            },
            milestonesSummary: {
              total: milestones.length,
              done: milestones.filter((m) => m.status === "Done").length,
              waitingClient: milestones.filter((m) => m.status === "Waiting Client").length,
              delayed: milestones.filter((m) => m.status === "Delayed").length,
            },
            dailyStoriesCount: stories.length,
            paidCampaignsCount: campaigns.length,
            matchingFeedPosts: filteredPosts,
            matchingMilestones: filteredMilestones,
          };
        }),
      };
    }

    /* ── 8. search_submissions_and_leads (super_admin ONLY) ── */
    if (name === "search_submissions_and_leads") {
      if (ctx.role !== "super_admin") {
        return { error: "Access denied: Client submissions and inbound leads are restricted to Super Admin." };
      }
      if (!firestore) {
        return { error: "Firestore client unavailable for reading submissions." };
      }
      const statusArg = strArg(args, "status").toLowerCase();
      const serviceArg = strArg(args, "service").toLowerCase();
      const qArg = strArg(args, "query");
      const lastDaysRaw = Number(args.lastDays);
      let fromDate = normalizeYmdArg(strArg(args, "fromDate"));
      let toDate = normalizeYmdArg(strArg(args, "toDate"));
      const limit = Math.min(40, Math.max(1, numArg(args, "limit", 20)));

      if (Number.isFinite(lastDaysRaw) && lastDaysRaw >= 1) {
        toDate = toDate ?? ctx.todayCairoYmd;
        fromDate = fromDate ?? shiftYmd(toDate, -(Math.min(365, Math.floor(lastDaysRaw)) - 1));
      }
      if (fromDate && !toDate) toDate = ctx.todayCairoYmd;

      const rawDocs = await firestore.queryCollection("submissions", []).catch(() => []);
      const mapped = rawDocs.map((d) => {
        const data = d.data;
        const subMs =
          toMillisSafe(data.submittedAt as never) ??
          toMillisSafe(data.timestamp as never) ??
          toMillisSafe(data.createdAt as never) ??
          0;
        const submittedYmd = subMs ? sessionDateYmd({ startTime: { toDate: () => new Date(subMs) } }) : null;
        const services = Array.isArray(data.services)
          ? data.services.map((x) => String(x)).filter(Boolean)
          : [];
        return {
          id: d.id,
          fullName: strArg(data, "fullName") || "Unknown Lead",
          company: strArg(data, "company") || "",
          email: strArg(data, "email") || "",
          phone: strArg(data, "phone") || "",
          status: (strArg(data, "status") || "new").toLowerCase(),
          services,
          meetingDate: strArg(data, "meetingDate") || null,
          meetingTime: strArg(data, "meetingTime") || null,
          projectDescription: strArg(data, "projectDescription").slice(0, 260),
          submittedAtMs: subMs,
          submittedYmd,
        };
      });

      const byStatus: Record<string, number> = {};
      for (const item of mapped) {
        byStatus[item.status] = (byStatus[item.status] ?? 0) + 1;
      }

      let filtered = mapped;
      if (statusArg && statusArg !== "all") {
        filtered = filtered.filter((s) => s.status === statusArg);
      }
      if (serviceArg) {
        filtered = filtered.filter((s) =>
          s.services.some((sv) => sv.toLowerCase().includes(serviceArg)),
        );
      }
      if (fromDate || toDate) {
        filtered = filtered.filter((s) => {
          if (!s.submittedYmd) return false;
          if (fromDate && s.submittedYmd < fromDate) return false;
          if (toDate && s.submittedYmd > toDate) return false;
          return true;
        });
      }
      if (qArg) {
        filtered = filtered.filter((s) =>
          fuzzyIncludes(
            `${s.fullName} ${s.company} ${s.email} ${s.phone} ${s.projectDescription} ${s.services.join(" ")}`,
            qArg,
          ),
        );
      }
      filtered.sort((a, b) => b.submittedAtMs - a.submittedAtMs);

      return {
        totalSubmissions: mapped.length,
        statusCounts: byStatus,
        matchedCount: filtered.length,
        leads: filtered.slice(0, limit),
      };
    }

    /* ── 9. search_activity_logs (super_admin ONLY, Supabase-first with 0 Firestore reads) ── */
    if (name === "search_activity_logs") {
      if (ctx.role !== "super_admin") {
        return { error: "Access denied: Activity logs are restricted to Super Admin." };
      }
      const actor = strArg(args, "actor");
      const entity = strArg(args, "entity").toLowerCase();
      const action = strArg(args, "action").toLowerCase();
      const qArg = strArg(args, "query");
      const lastDaysRaw = Number(args.lastDays);
      let fromDate = normalizeYmdArg(strArg(args, "fromDate"));
      let toDate = normalizeYmdArg(strArg(args, "toDate"));
      const limit = Math.min(50, Math.max(1, numArg(args, "limit", 25)));

      if (Number.isFinite(lastDaysRaw) && lastDaysRaw >= 1) {
        toDate = toDate ?? ctx.todayCairoYmd;
        fromDate = fromDate ?? shiftYmd(toDate, -(Math.min(365, Math.floor(lastDaysRaw)) - 1));
      }
      if (fromDate && !toDate) toDate = ctx.todayCairoYmd;

      const sbRes = await queryActivityLogsFromSupabase({
        q: qArg || undefined,
        entityType: entity || undefined,
        action: action || undefined,
        actorEmail: actor && actor.includes("@") ? actor : undefined,
        fromIso: fromDate ? new Date(cairoStartOfDayMs(fromDate)).toISOString() : undefined,
        toIso: toDate ? new Date(cairoEndOfDayMs(toDate)).toISOString() : undefined,
        limit: 80,
        supabase: opts?.supabase,
        env: opts?.env,
        fetchImpl: opts?.fetchImpl,
      });

      if (sbRes.source === "supabase") {
        let rows = sbRes.rows;
        if (actor && !actor.includes("@")) {
          const actorLow = actor.toLowerCase();
          rows = rows.filter(
            (r) =>
              r.actor_email.toLowerCase().includes(actorLow) ||
              (r.actor_role || "").toLowerCase().includes(actorLow),
          );
        }
        return {
          source: "supabase",
          totalMatched: rows.length,
          entries: rows.slice(0, limit).map((r) => ({
            id: r.id,
            action: r.action,
            entity: r.entity_type,
            entityId: r.entity_id,
            label: r.label,
            detail: r.detail,
            actorEmail: r.actor_email,
            actorRole: r.actor_role,
            createdAt: r.created_at,
          })),
        };
      }

      // Fallback to Firestore `activityLog` if Supabase isn't configured
      if (!firestore) {
        return { source: "fallback", totalMatched: 0, entries: [] };
      }
      const docs = await firestore.queryCollection("activityLog", []).catch(() => []);
      let entries = docs.map((d) => {
        const data = d.data;
        const ms = toMillisSafe(data.createdAt as never) ?? 0;
        return {
          id: d.id,
          action: strArg(data, "action"),
          entity: strArg(data, "entity"),
          entityId: strArg(data, "entityId") || null,
          label: strArg(data, "label"),
          detail: strArg(data, "detail") || null,
          actorEmail: strArg(data, "actorEmail"),
          actorRole: null as string | null,
          createdAt: ms ? new Date(ms).toISOString() : "",
          ms,
        };
      });
      if (entity && entity !== "all") entries = entries.filter((e) => e.entity.toLowerCase() === entity);
      if (action && action !== "all") entries = entries.filter((e) => e.action.toLowerCase() === action);
      if (actor) entries = entries.filter((e) => e.actorEmail.toLowerCase().includes(actor.toLowerCase()));
      if (fromDate || toDate) {
        const startMs = fromDate ? cairoStartOfDayMs(fromDate) : 0;
        const endMs = toDate ? cairoEndOfDayMs(toDate) : Number.MAX_SAFE_INTEGER;
        entries = entries.filter((e) => e.ms >= startMs && e.ms <= endMs);
      }
      if (qArg) {
        entries = entries.filter((e) =>
          fuzzyIncludes(`${e.label} ${e.detail ?? ""} ${e.actorEmail} ${e.entity}`, qArg),
        );
      }
      entries.sort((a, b) => b.ms - a.ms);
      return {
        source: "firestore_fallback",
        totalMatched: entries.length,
        entries: entries.slice(0, limit).map((e) => ({
          id: e.id,
          action: e.action,
          entity: e.entity,
          entityId: e.entityId,
          label: e.label,
          detail: e.detail,
          actorEmail: e.actorEmail,
          actorRole: e.actorRole,
          createdAt: e.createdAt,
        })),
      };
    }

    return { error: `Unknown tool "${name}".` };
  };
}
