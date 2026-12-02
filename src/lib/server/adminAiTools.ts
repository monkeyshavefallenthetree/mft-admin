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
import { addDaysToYmd, formatCairoTime } from "@/lib/admin/cairoTime";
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
import type { FirestoreDocRecord, ServerFirestoreClient } from "@/lib/server/firestoreRest";

const SEARCH_TASKS_DEF: AiToolDefinition = {
  name: "search_tasks",
  description:
    "Search ALL studio/workspace tasks by project, worker, Account Manager, status stage (assigned, in-progress, edit, pending-approval, completed), Edits by Sherif, overdue flag, or bilingual keyword. Returns full briefItems, submissions, unresolved Edits by Sherif, assignedByName, priority, dueDate, and stage.",
  parameters: {
    type: "object",
    properties: {
      projectName: { type: "string", description: "Optional project name or ID filter" },
      workerName: { type: "string", description: "Optional assigned worker name or ID filter" },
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
      query: {
        type: "string",
        description: "Optional free-text Arabic/English search across title, description, brief items, and Sherif edits",
      },
      limit: { type: "number", description: "Max tasks to return (default 15, max 30)" },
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
    "Fetch detailed profile for a worker by name or ID: department, role, hireDate, hourly/monthly pay info, today shift & recent 7-day workSessions hours, pending/recent exceptions, reimbursements, penalties, and (for Super Admin) assigned tasks.",
  parameters: {
    type: "object",
    properties: {
      workerNameOrId: {
        type: "string",
        description: "Worker ID or partial/full name (Arabic or English)",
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
    "Fetch full live HR & Payroll records without truncation: today's full attendance/online/late/idle roster, full pending exceptions/reimbursements/workers queue, penalties & payroll adjustments, or exact HR-POL-2026 settings.",
  parameters: {
    type: "object",
    properties: {
      scope: {
        type: "string",
        description: "Which HR dataset to retrieve",
        enum: ["today_attendance", "pending_queue", "penalties_and_adjustments", "policy_2026"],
      },
    },
    required: ["scope"],
  },
};

/** Returns strictly role-gated tool schemas so models never even see unauthorized tools. */
export function getAdminAiToolDefinitions(role: AdminRole): AiToolDefinition[] {
  if (role === "super_admin") {
    return [
      SEARCH_TASKS_DEF,
      GET_PROJECT_DETAILS_DEF,
      SEARCH_CLIENT_VAULT_DEF,
      GET_AM_WORKSPACE_OVERVIEW_DEF,
      GET_WORKER_DETAILS_HR_DEF,
      GET_HR_AND_PAYROLL_SUMMARY_DEF,
    ];
  }
  if (role === "ops_admin") {
    return [
      SEARCH_TASKS_DEF,
      GET_PROJECT_DETAILS_DEF,
      SEARCH_CLIENT_VAULT_DEF,
      GET_AM_WORKSPACE_OVERVIEW_DEF,
      GET_WORKER_DETAILS_OPS_DEF,
    ];
  }
  // hr_admin: HR tools ONLY
  return [GET_WORKER_DETAILS_HR_DEF, GET_HR_AND_PAYROLL_SUMMARY_DEF];
}

/* ────────────────────── Normalization & Fuzzy Match Helpers ────────────────────── */

function normText(s: string): string {
  return s
    .toLowerCase()
    .replace(/[\u064B-\u065F\u0670]/g, "")
    .replace(/[أإآ]/g, "ا")
    .replace(/ى/g, "ي")
    .replace(/ة/g, "ه")
    .replace(/[^a-z0-9\u0600-\u06FF@._-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function fuzzyIncludes(haystack: string, needle: string): boolean {
  const n = normText(needle);
  if (!n) return true;
  const h = normText(haystack);
  if (h.includes(n)) return true;
  const tokens = n.split(" ").filter((t) => t.length >= 2);
  if (tokens.length === 0) return h.includes(n);
  return tokens.every((t) => h.includes(t));
}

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
): (name: string, args: Record<string, unknown>) => Promise<unknown> {
  const role = ctx.role;
  const canOps = role === "super_admin" || role === "ops_admin";
  const canHr = role === "super_admin" || role === "hr_admin";
  const store = ctx.toolStore;
  const projectNameById = new Map((store?.projects ?? []).map((p) => [p.id, p.name]));

  // Per-request cache for `vaultItems` collectionGroup
  let cachedVaultPromise: Promise<ProjectVaultItem[]> | null = null;
  const loadVaultItemsOnce = async (): Promise<ProjectVaultItem[]> => {
    if (!canOps || !firestore?.queryCollectionGroup) return [];
    if (!cachedVaultPromise) {
      cachedVaultPromise = firestore
        .queryCollectionGroup("vaultItems")
        .then((docs) => docs.map((d) => normalizeVaultDoc(d, projectNameById)))
        .catch(() => []);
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
      const limit = Math.min(30, Math.max(1, numArg(args, "limit", 15)));

      const matches = allTasks.filter((t) => {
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
        if (queryText) {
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
          if (!fuzzyIncludes(blob, queryText)) return false;
        }
        return true;
      });

      return {
        totalMatched: matches.length,
        returned: Math.min(matches.length, limit),
        tasks: matches.slice(0, limit).map(formatTaskForTool),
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
        const match =
          roster.find((w) => w.id === q) ??
          roster.find((w) => normText(w.name) === normText(q)) ??
          roster.find((w) => fuzzyIncludes(`${w.name} ${w.emailPrefix ?? ""} ${w.department}`, q));

        if (!match) {
          return {
            found: false,
            message: `No approved team member matched "${q}".`,
            roster: roster.slice(0, 25).map((w) => ({ id: w.id, name: w.name, department: w.department })),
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
      const match =
        hrWorkers.find((w) => w.id === q) ??
        hrWorkers.find((w) => normText(w.name) === normText(q)) ??
        hrWorkers.find((w) => fuzzyIncludes(`${w.name} ${w.email} ${w.department}`, q));

      if (!match) {
        return {
          found: false,
          message: `No worker matched "${q}".`,
          availableWorkers: hrWorkers.slice(0, 25).map((w) => ({
            id: w.id,
            name: w.name,
            department: w.department,
            status: w.status,
          })),
        };
      }

      const todaySession = (store?.hrTodaySessions ?? []).find((s) => s.workerId === match.id) ?? null;

      // Lazy-load 7-day workSessions using a SINGLE filter (workerId == match.id -> index-free!)
      const cutoff7d = addDaysToYmd(ctx.todayCairoYmd, -7);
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
              return d >= cutoff7d && d <= ctx.todayCairoYmd;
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
            .slice(0, 10);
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
      const scope = strArg(args, "scope") || "today_attendance";

      if (scope === "today_attendance") {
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

      if (scope === "pending_queue") {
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

      if (scope === "penalties_and_adjustments") {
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

    return { error: `Unknown tool "${name}".` };
  };
}
