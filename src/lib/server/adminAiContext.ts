/**
 * Role-scoped live workspace snapshot loader for MFT Admin Super AI.
 *
 * Isolation rules:
 * - Uses caller's verified Firebase ID token via `createFirestoreRestClient` (Firestore rules reinforce scope).
 * - `ops_admin`: Strictly scoped to THIS Account Manager's own workspaceAccounts, own projects, own tasks,
 *   and non-sensitive approved worker directory (id, name, department, role ONLY — NEVER other AMs' data,
 *   client submissions, client portals, hourlyRate, expectedSalary, workSessions, exceptions, reimbursements, or payroll).
 * - `hr_admin`: Workers (approved/pending), today's workSessions (live active/late/idle/hours), pending exceptions,
 *   pending reimbursements, HR settings & HR-POL-2026 rules — NEVER projects, tasks, client leads, or client portal.
 * - `super_admin`: Full Ops + HR + recent activityLog highlights.
 * - Serialized prompt context is strictly capped to `<= 6,500 chars` (safe for Groq's 8K TPM limit).
 */

import { getAccountManagerProfile, type AdminRole } from "@/lib/admin/nav";
import { cairoYmd, formatCairoTime } from "@/lib/admin/cairoTime";
import { DEFAULT_HR_SETTINGS, isLateTodayHtml, type HrSettings } from "@/lib/admin/hrReports";
import { policyConfigFromSettings } from "@/lib/admin/hrPolicy2026";
import { effectiveSessionWorkMs, type SessionLike } from "@/lib/admin/workTime";
import { isMissionSession, toMillisSafe } from "@/lib/admin/shiftLifecycle";
import {
  getStaffRoleBadgeLabel,
  isStaffShiftRole,
  isVerifiedAdminStaffSession,
} from "@/lib/admin/staffShiftLifecycle";
import {
  computeSharedAccountsAndProjects,
  getProjectAccountIds,
  getProjectAmProfiles,
  isProjectManagedByAm,
  type WorkspaceAccount,
  type WorkspaceProjectLike,
  type WorkspaceTaskLike,
} from "@/lib/admin/workspace";
import {
  createFirestoreRestClient,
  type FirestoreDocRecord,
  type ServerFirestoreClient,
} from "@/lib/server/firestoreRest";
import { getSupabaseServerClient } from "@/lib/server/supabaseServer";
import type { SupabaseClient } from "@supabase/supabase-js";

export interface SafeWorkerRosterEntry {
  id: string;
  name: string;
  department: string;
  role: string;
  status: string;
  emailPrefix?: string;
  skills?: string[];
  specialties?: string[];
}

export interface OpsSnapshot {
  projectsTotal: number;
  myWorkspaceProjectsCount?: number;
  activeProjects: Array<{
    id: string;
    name: string;
    client: string;
    status: string;
    accountId?: string;
    accountManager?: string;
    inMyWorkspace?: boolean;
    sharedWith?: string[];
  }>;
  workspaceAccountsTotal: number;
  workspaceAccounts: Array<{
    id: string;
    name: string;
    ownerName: string;
    ownerEmail: string;
    status: string;
    priority: string;
    linkedProjectsCount: number;
  }>;
  sharedAccounts?: Array<{
    name: string;
    owners: string[];
    reason: string;
    sharedProjectsCount: number;
    openTasks: number;
    tasksByAm: Record<string, number>;
  }>;
  taskAssignerCounts: Array<{ assigner: string; count: number }>;
  tasksTotal: number;
  openTasks: number;
  assignedCount?: number;
  editCount?: number;
  pendingApprovalCount?: number;
  overdueCount?: number;
  completedCount?: number;
  returnedBySherifCount?: number;
  pendingApprovalTasks: Array<{
    id: string;
    title: string;
    assignee: string;
    assignedBy?: string;
    project: string;
  }>;
  overdueTasks: Array<{
    id: string;
    title: string;
    assignee: string;
    assignedBy?: string;
    dueDate: string;
  }>;
  openTasksList?: Array<{
    id: string;
    title: string;
    status: string;
    assignee: string;
    assignedBy?: string;
    project: string;
  }>;
  inProgressCount: number;
  newSubmissionsCount: number;
  latestSubmissions: Array<{ id: string; name: string; company: string; service: string; status: string }>;
  clientPortalsCount: number;
  clientPortalsSummary: string[];
  approvedWorkerRoster: SafeWorkerRosterEntry[];
}

export interface HrSnapshot {
  approvedWorkersCount: number;
  pendingWorkersCount: number;
  pendingWorkers: Array<{ id: string; name: string; department: string; role: string }>;
  approvedWorkerRoster: SafeWorkerRosterEntry[];
  todaySessionsCount: number;
  liveOnlineWorkers: Array<{ name: string; department: string; idle: boolean; hours: number; clockIn: string }>;
  lateTodayWorkers: Array<{ name: string; clockIn: string }>;
  idleTodayWorkers: string[];
  pendingExceptionsCount: number;
  pendingExceptions: Array<{
    id: string;
    workerId: string;
    workerName: string;
    type: string;
    date: string;
    minutes?: number;
  }>;
  pendingReimbursementsCount: number;
  pendingReimbursements: Array<{
    id: string;
    workerName: string;
    type: string;
    stage: string;
    amount: number;
  }>;
  holidaysCount?: number;
  penaltiesCount?: number;
  hrSettings: {
    standardHours: number;
    shiftStartTime: string;
    lateCutoffTime: string;
    graceMinutes: number;
    weekendDays: number[];
    policy2026Enabled: boolean;
  };
  policySummary: string;
}

export interface AdminToolTaskBriefItem {
  title: string;
  link?: string;
  description?: string;
}

export interface AdminToolTaskSubmission {
  title: string;
  fileLink?: string;
  note?: string;
  submittedByName?: string;
  submittedAt?: string;
}

export interface AdminToolTaskEdit {
  fileName?: string;
  fileLink?: string;
  note: string;
  resolved: boolean;
  byName?: string;
  at?: string;
}

export interface AdminToolTaskRecord {
  id: string;
  title: string;
  description: string;
  status: string;
  priority: string;
  department: string;
  dueDate: string | null;
  createdAtYmd?: string;
  updatedAtYmd?: string;
  completedAtYmd?: string;
  assignedAtYmd?: string;
  activityYmd?: string;
  assignedTo: string[];
  assignedWorkerNames: string[];
  assignedByName?: string;
  assignedByEmail?: string;
  projectId?: string;
  projectName: string;
  accountId?: string;
  briefItems: AdminToolTaskBriefItem[];
  submissions: AdminToolTaskSubmission[];
  edits: AdminToolTaskEdit[];
  returnedBySherif: boolean;
  rejectionReason?: string;
}

export interface AdminToolProjectRecord {
  id: string;
  name: string;
  clientName: string;
  status: string;
  description: string;
  accountIds: string[];
  accountManagerEmails: string[];
  accountManagerNames: string[];
  inMyWorkspace?: boolean;
}

export interface AdminToolAccountRecord {
  id: string;
  name: string;
  industry: string;
  status: string;
  priority: string;
  ownerName: string;
  ownerEmail: string;
  linkedProjectIds: string[];
  contactName: string;
  notes: string;
}

export interface AdminToolHrWorkerRecord {
  id: string;
  name: string;
  email: string;
  department: string;
  role: string;
  status: string;
  hireDate: string | null;
  systemStartDate: string | null;
  hourlyRate: number;
  expectedSalary: number;
  employmentType: string;
}

export interface AdminToolHrExceptionRecord {
  id: string;
  workerId: string;
  workerName: string;
  type: string;
  status: string;
  date: string;
  endDate?: string;
  minutes?: number;
  leaveDays?: number;
  reason?: string;
  adminResponse?: string;
}

export interface AdminToolHrReimbursementRecord {
  id: string;
  workerId: string;
  workerName: string;
  type: string;
  stage: string;
  amount: number;
  invoiceAmount?: number;
  approvedAmount?: number;
  date: string;
  purpose: string;
  routeFrom?: string;
  routeTo?: string;
}

export interface AdminToolHrSessionRecord {
  id: string;
  workerId: string;
  workerName: string;
  department: string;
  staffRole?: string;
  date: string;
  clockIn: string;
  isActive: boolean;
  idle: boolean;
  late: boolean;
  hours: number;
  currentTaskTitle?: string;
}

export interface AdminToolHrPenaltyRecord {
  id: string;
  workerId: string;
  workerName: string;
  type: string;
  amount: number;
  date: string;
  reason: string;
}

export interface AdminToolHrAdjustmentRecord {
  id: string;
  workerId: string;
  workerName: string;
  type: string;
  amount: number;
  date: string;
  reason: string;
  status: string;
}

/**
 * Full RBAC-scoped records kept in memory ONLY for server-side tool execution.
 * NEVER serialized into `serializeAdminContext(...)` so prompts stay slim & token-safe.
 */
export interface AdminAiToolStore {
  tasks: AdminToolTaskRecord[];
  projects: AdminToolProjectRecord[];
  workspaceAccounts: AdminToolAccountRecord[];
  approvedRoster: SafeWorkerRosterEntry[];
  /** Strictly populated for `super_admin` and `hr_admin` ONLY (undefined for `ops_admin`). */
  hrWorkers?: AdminToolHrWorkerRecord[];
  hrExceptions?: AdminToolHrExceptionRecord[];
  hrReimbursements?: AdminToolHrReimbursementRecord[];
  hrTodaySessions?: AdminToolHrSessionRecord[];
  hrPenalties?: AdminToolHrPenaltyRecord[];
  hrPayrollAdjustments?: AdminToolHrAdjustmentRecord[];
  hrSettingsMerged?: HrSettings;
}

export interface AdminAiWorkspaceContext {
  role: AdminRole;
  actorUid?: string;
  actorEmail?: string;
  pathname: string;
  todayCairoYmd: string;
  cairoTimeLabel: string;
  ops?: OpsSnapshot;
  hr?: HrSnapshot;
  recentActivity?: Array<{ action: string; entity: string; label: string }>;
  /** Non-serialized full role-scoped store for server-side AI tool execution. */
  toolStore?: AdminAiToolStore;
}

function str(val: unknown, fallback = ""): string {
  return typeof val === "string" ? val.trim() : fallback;
}

function num(val: unknown, fallback = 0): number {
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

function workerFullName(data: Record<string, unknown>, fallbackId: string): string {
  const full = `${str(data.firstName)} ${str(data.lastName)}`.trim();
  return full || str(data.name) || str(data.email) || fallbackId;
}

function toSafeRoster(docs: FirestoreDocRecord[]): SafeWorkerRosterEntry[] {
  return docs
    .map((d) => {
      const rawEmail = str(d.data.email).toLowerCase();
      const emailPrefix = rawEmail.includes("@") ? rawEmail.split("@")[0].trim() : undefined;
      const role = str(d.data.role || d.data.jobTitle || d.data.position || d.data.title, "member");
      const rawSkills = d.data.skills;
      const skills = Array.isArray(rawSkills)
        ? rawSkills.map((x) => str(x)).filter(Boolean)
        : typeof rawSkills === "string"
          ? rawSkills
              .split(/[,/]+/)
              .map((s) => s.trim())
              .filter(Boolean)
          : [];
      return {
        id: d.id,
        name: workerFullName(d.data, d.id),
        department: str(d.data.department, "general"),
        role,
        status: str(d.data.status, "pending"),
        ...(emailPrefix ? { emailPrefix } : {}),
        ...(skills.length > 0 ? { skills } : {}),
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

function parseDueYmd(raw: unknown): string | null {
  if (typeof raw === "string" && /^\d{4}-\d{2}-\d{2}/.test(raw.trim())) {
    return raw.trim().slice(0, 10);
  }
  const ms = toMillisSafe(raw as Date | string | number | null | undefined);
  if (ms != null) return cairoYmd(ms);
  return null;
}

function parseOptionalYmd(raw: unknown): string | undefined {
  return parseDueYmd(raw) ?? undefined;
}

function maxYmd(candidates: Array<string | undefined | null>): string | undefined {
  let best: string | undefined;
  for (const c of candidates) {
    if (!c || !/^\d{4}-\d{2}-\d{2}$/.test(c)) continue;
    if (!best || c > best) best = c;
  }
  return best;
}

function enrichRosterSpecialtiesFromTasks(
  roster: SafeWorkerRosterEntry[],
  tasks: AdminToolTaskRecord[],
): void {
  const countsByWorker = new Map<string, Map<string, number>>();
  const bump = (workerId: string, specialty: string, weight = 1) => {
    let m = countsByWorker.get(workerId);
    if (!m) {
      m = new Map();
      countsByWorker.set(workerId, m);
    }
    m.set(specialty, (m.get(specialty) ?? 0) + weight);
  };

  for (const t of tasks) {
    if (t.assignedTo.length === 0) continue;
    const text = `${t.title} ${t.description} ${t.department} ${t.briefItems.map((b) => b.title).join(" ")}`.toLowerCase();
    const matchedSpecs: Array<[string, number]> = [];
    if (/\b(ads|media\s*buy|media\s*plan|campaign|roas|budget|performance|meta\s*ads|google\s*ads)\b|ميديا\s*باير|إعلانات|اعلانات/.test(text)) {
      matchedSpecs.push(["Media Buyer", 2]);
    }
    if (/\b(design|carousel|banner|logo|mood\s*board|business\s*card|contract\s*cover|artwork|branding|visual)\b|ديزاين|تصميم/.test(text) || t.department === "design") {
      matchedSpecs.push(["Graphic Designer", 1]);
    }
    if (/\b(video|reel|reels|shooting|montage|motion)\b|فيديو|مونتاج|تصوير/.test(text) || t.department === "video") {
      matchedSpecs.push(["Video Editor", 1]);
    }
    if (/\b(caption|captions|script|copy|content\s*plan|content)\b|كابشن|محتوى|كونتنت/.test(text) || t.department === "content") {
      matchedSpecs.push(["Content & Copywriter", 1]);
    }
    if (/\b(web|website|frontend|backend|seo|landing)\b|برمجة|مطور/.test(text) || t.department === "web") {
      matchedSpecs.push(["Web / Tech Developer", 1]);
    }
    for (const wid of t.assignedTo) {
      for (const [spec, w] of matchedSpecs) {
        bump(wid, spec, w);
      }
    }
  }

  for (const w of roster) {
    const counts = countsByWorker.get(w.id) ?? new Map<string, number>();
    const profileText = `${w.role} ${w.department} ${(w.skills ?? []).join(" ")}`.toLowerCase();
    if (/media\s*buy|ads|performance|ميديا\s*باير/.test(profileText)) {
      counts.set("Media Buyer", (counts.get("Media Buyer") ?? 0) + 5);
    }
    if (/design|graphic|art\s*director|مصمم/.test(profileText)) {
      counts.set("Graphic Designer", (counts.get("Graphic Designer") ?? 0) + 5);
    }
    if (/video|motion|montage|shoot|مونتير/.test(profileText)) {
      counts.set("Video Editor", (counts.get("Video Editor") ?? 0) + 5);
    }
    if (/content|copy|social|محتوى/.test(profileText)) {
      counts.set("Content & Copywriter", (counts.get("Content & Copywriter") ?? 0) + 5);
    }
    if (/web|dev|seo|tech|مطور/.test(profileText)) {
      counts.set("Web / Tech Developer", (counts.get("Web / Tech Developer") ?? 0) + 5);
    }

    const sorted = Array.from(counts.entries())
      .sort((a, b) => b[1] - a[1])
      .map(([spec]) => spec);
    if (sorted.length > 0) {
      w.specialties = sorted;
    }
  }
}

function buildPolicySummary(settings: HrSettings): string {
  const pcfg = policyConfigFromSettings(settings);
  const grace = settings.gracePeriodMinutes ?? 60;
  return [
    `HR-POL-2026 (${settings.policy2026Enabled !== false ? "Active" : "Legacy"}):`,
    `Window ${pcfg.shiftStartTime}–${pcfg.lateCutoffTime} Cairo (grace ${grace}m; 11:01+ = late, ${pcfg.permissionMinMinutes}m floor, ${pcfg.permissionRoundingBlock}m increments up to ${pcfg.permissionMaxSingleMinutes}m single cap).`,
    `Shift ${pcfg.standardHours}h; strictly 1 shift clock-in per Cairo day; 2h active-presence check-in with 10m window.`,
    `Monthly permissions: max ${pcfg.permissionMaxCount} permissions / ${pcfg.permissionMaxMinutes} min total; uncovered <=${pcfg.veryLateCutoffTime} = 0.25d, >${pcfg.veryLateCutoffTime} = 0.5d.`,
    `Overtime: strictly admin-approved only; day ${pcfg.dayOtMultiplier}x / night (${pcfg.nightWindowStart}–${pcfg.dayWindowStart}) ${pcfg.nightOtMultiplier}x${pcfg.nightShiftAllowance > 0 ? ` + ${pcfg.nightShiftAllowance} EGP night allowance` : ""}.`,
    `Annual leave: ${pcfg.probationMonths}m probation, then ${pcfg.leaveRateYear1}d/mo Year 1 (15d) and ${pcfg.leaveRateYear2}d/mo Year 2+ (21d), legal carry-over cap ${pcfg.maxCarryOverDays}d.`,
  ].join(" ");
}

interface ActivityHighlightItem {
  action: string;
  entity: string;
  label: string;
  createdAtMs: number;
}

async function loadRecentActivityHybrid(
  sb: SupabaseClient | null,
  firestoreFallback: () => Promise<FirestoreDocRecord[]>,
): Promise<ActivityHighlightItem[]> {
  if (sb) {
    try {
      const { data, error } = await sb
        .from("activity_logs")
        .select("action, entity_type, label, created_at")
        .order("created_at", { ascending: false })
        .limit(6);

      if (!error && Array.isArray(data)) {
        return (data as Array<Record<string, unknown>>).map((row) => {
          const parsed = typeof row.created_at === "string" ? Date.parse(row.created_at) : NaN;
          return {
            action: str(row.action, "updated"),
            entity: str(row.entity_type, "system"),
            label: str(row.label, "Activity"),
            createdAtMs: Number.isFinite(parsed) ? parsed : 0,
          };
        });
      }
    } catch {
      /* fall through to Firestore */
    }
  }

  const docs = await firestoreFallback();
  return [...docs]
    .sort(
      (a, b) =>
        (toMillisSafe(b.data.createdAt as Date | null) ?? 0) -
        (toMillisSafe(a.data.createdAt as Date | null) ?? 0),
    )
    .slice(0, 6)
    .map((a) => ({
      action: str(a.data.action, "updated"),
      entity: str(a.data.entity, "system"),
      label: str(a.data.label, a.id),
      createdAtMs: toMillisSafe(a.data.createdAt as Date | null) ?? 0,
    }));
}

export async function loadAdminAiContext(params: {
  role: AdminRole;
  actorUid?: string;
  actorEmail?: string;
  pathname?: string;
  idToken?: string;
  firestore?: ServerFirestoreClient;
  supabase?: SupabaseClient | null;
  env?: Record<string, string | undefined>;
  nowMs?: number;
  fetchImpl?: typeof fetch;
}): Promise<AdminAiWorkspaceContext> {
  const nowMs = params.nowMs ?? Date.now();
  const todayCairoYmd = cairoYmd(nowMs);
  const cairoTimeLabel = formatCairoTime(nowMs);
  const pathname = (params.pathname || "/admin").slice(0, 120);
  const cleanActorUid = (params.actorUid || "").trim() || undefined;
  const cleanActorEmail = (params.actorEmail || "").trim().toLowerCase();

  const client =
    params.firestore ??
    (params.idToken ? createFirestoreRestClient(params.idToken, params.fetchImpl ?? fetch) : null);

  const ctx: AdminAiWorkspaceContext = {
    role: params.role,
    ...(cleanActorUid ? { actorUid: cleanActorUid } : {}),
    ...(cleanActorEmail ? { actorEmail: cleanActorEmail } : {}),
    pathname,
    todayCairoYmd,
    cairoTimeLabel,
  };

  if (!client) return ctx;

  const canOps = params.role === "super_admin" || params.role === "ops_admin";
  const canHr = params.role === "super_admin" || params.role === "hr_admin";
  const isSuper = params.role === "super_admin";
  const isOpsOnly = params.role === "ops_admin";
  const sb = isSuper
    ? getSupabaseServerClient({
        env: params.env,
        fetchImpl: params.fetchImpl,
        clientOverride: params.supabase,
      })
    : null;

  const safeQuery = async (
    col: string,
    filters: Array<{ field: string; op: "EQUAL" | "LESS_THAN" | "GREATER_THAN"; value: unknown }> = [],
  ): Promise<FirestoreDocRecord[]> => {
    try {
      return await client.queryCollection(col, filters);
    } catch {
      return [];
    }
  };
  const safeDoc = async (docPath: string): Promise<FirestoreDocRecord | null> => {
    try {
      return await client.getDocument(docPath);
    } catch {
      return null;
    }
  };

  const [
    workersRes,
    projectsRes,
    tasksRes,
    submissionsRes,
    portalsRes,
    workspaceAccountsRes,
    todaySessionsRes,
    approvedOtRes,
    pendingExceptionsRes,
    reimbursementsRes,
    holidaysRes,
    penaltiesRes,
    payrollAdjustmentsRes,
    hrSettingsRes,
    activityRes,
  ] = await Promise.allSettled([
    safeQuery("workers"),
    canOps ? safeQuery("projects") : Promise.resolve([]),
    canOps ? safeQuery("tasks") : Promise.resolve([]),
    isSuper ? safeQuery("submissions") : Promise.resolve([]),
    isSuper ? safeDoc("settings/client_portals_v1") : Promise.resolve(null),
    isSuper
      ? safeQuery("workspaceAccounts")
      : isOpsOnly && cleanActorEmail
        ? safeQuery("workspaceAccounts", [{ field: "ownerEmail", op: "EQUAL", value: cleanActorEmail }])
        : Promise.resolve([]),
    canHr ? safeQuery("workSessions", [{ field: "date", op: "EQUAL", value: todayCairoYmd }]) : Promise.resolve([]),
    canHr
      ? safeQuery("exceptionRequests", [{ field: "type", op: "EQUAL", value: "overtime" }])
      : Promise.resolve([]),
    canHr ? safeQuery("exceptionRequests", [{ field: "status", op: "EQUAL", value: "pending" }]) : Promise.resolve([]),
    canHr ? safeQuery("reimbursements") : Promise.resolve([]),
    canHr ? safeQuery("holidays") : Promise.resolve([]),
    canHr ? safeQuery("penalties") : Promise.resolve([]),
    canHr ? safeQuery("payrollAdjustments") : Promise.resolve([]),
    canHr ? safeDoc("settings/hr") : Promise.resolve(null),
    isSuper ? loadRecentActivityHybrid(sb, () => safeQuery("activityLog")) : Promise.resolve([]),
  ]);

  const allWorkerDocs = workersRes.status === "fulfilled" ? workersRes.value : [];
  const allRoster = toSafeRoster(allWorkerDocs);
  const approvedRoster = allRoster.filter((w) => w.status === "approved");
  const workerNameById = new Map(allRoster.map((w) => [w.id, w.name]));
  const approvedIdSet = new Set(approvedRoster.map((w) => w.id));

  const toolStore: AdminAiToolStore = {
    tasks: [],
    projects: [],
    workspaceAccounts: [],
    approvedRoster,
  };
  ctx.toolStore = toolStore;

  if (canOps) {
    const rawProjectDocs = projectsRes.status === "fulfilled" ? projectsRes.value : [];
    const rawTaskDocs = tasksRes.status === "fulfilled" ? tasksRes.value : [];
    const submissionDocs = isSuper && submissionsRes.status === "fulfilled" ? submissionsRes.value : [];
    const portalsDoc = isSuper && portalsRes.status === "fulfilled" ? portalsRes.value : null;
    const rawWorkspaceDocs = workspaceAccountsRes.status === "fulfilled" ? workspaceAccountsRes.value : [];

    // Strict per-AM isolation on private `workspaceAccounts`, `submissions`, `client_portals`, and HR,
    // while ALL studio projects appear in `/admin/projects` (tagged `inMyWorkspace` vs `studio`).
    const workspaceDocs = isOpsOnly
      ? cleanActorEmail
        ? rawWorkspaceDocs.filter((a) => str(a.data.ownerEmail).toLowerCase() === cleanActorEmail)
        : []
      : rawWorkspaceDocs;
    const ownedAccountIdSet = new Set(workspaceDocs.map((a) => a.id));

    const toProjectLike = (p: FirestoreDocRecord): WorkspaceProjectLike => ({
      id: p.id,
      name: str(p.data.name, "Untitled"),
      clientName: str(p.data.clientName || p.data.client) || null,
      status: str(p.data.status, "active"),
      accountId: str(p.data.accountId) || null,
      accountIds: Array.isArray(p.data.accountIds)
        ? p.data.accountIds.filter((x): x is string => typeof x === "string")
        : null,
      accountManagerEmail: str(p.data.accountManagerEmail).toLowerCase() || null,
      accountManagerEmails: Array.isArray(p.data.accountManagerEmails)
        ? p.data.accountManagerEmails.filter((x): x is string => typeof x === "string")
        : null,
      accountManagerName: str(p.data.accountManagerName) || null,
      accountManagerNames: Array.isArray(p.data.accountManagerNames)
        ? p.data.accountManagerNames.filter((x): x is string => typeof x === "string")
        : null,
    });

    const allProjectLikes = rawProjectDocs.map(toProjectLike);
    const projectLikeById = new Map(allProjectLikes.map((pl) => [pl.id, pl]));

    const ownedProjectIdSet = new Set(
      isOpsOnly
        ? cleanActorEmail
          ? allProjectLikes
              .filter((p) => isProjectManagedByAm(p, cleanActorEmail, ownedAccountIdSet))
              .map((p) => p.id)
          : []
        : allProjectLikes.map((p) => p.id),
    );
    const projectDocs = rawProjectDocs;

    const taskDocs = isOpsOnly
      ? cleanActorEmail
        ? rawTaskDocs.filter((t) => {
            const pId = str(t.data.projectId);
            const aId = str(t.data.accountId);
            const createdEmail = str(t.data.createdByEmail).toLowerCase();
            const assignedEmail = str(t.data.assignedByEmail).toLowerCase();
            return (
              (Boolean(pId) && ownedProjectIdSet.has(pId)) ||
              (Boolean(aId) && ownedAccountIdSet.has(aId)) ||
              createdEmail === cleanActorEmail ||
              assignedEmail === cleanActorEmail
            );
          })
        : []
      : rawTaskDocs;

    const workspaceAccounts: OpsSnapshot["workspaceAccounts"] = workspaceDocs.slice(0, 25).map((acc) => ({
      id: acc.id,
      name: str(acc.data.name, "Account"),
      ownerName: str(acc.data.ownerName || acc.data.ownerEmail, "Account Manager"),
      ownerEmail: str(acc.data.ownerEmail).toLowerCase(),
      status: str(acc.data.status, "active"),
      priority: str(acc.data.priority, "normal"),
      linkedProjectsCount: Array.isArray(acc.data.linkedProjectIds) ? acc.data.linkedProjectIds.length : 0,
    }));

    const fullAccountsForShared: WorkspaceAccount[] = isSuper
      ? workspaceDocs.map((acc) => ({
          id: acc.id,
          name: str(acc.data.name, "Account"),
          code: str(acc.data.code),
          industry: str(acc.data.industry),
          status: (str(acc.data.status, "active") as WorkspaceAccount["status"]) || "active",
          priority: (str(acc.data.priority, "normal") as WorkspaceAccount["priority"]) || "normal",
          services: Array.isArray(acc.data.services)
            ? acc.data.services.filter((x): x is string => typeof x === "string")
            : [],
          contactName: str(acc.data.contactName),
          contactPhone: str(acc.data.contactPhone),
          contactEmail: str(acc.data.contactEmail),
          notes: str(acc.data.notes),
          ownerEmail: str(acc.data.ownerEmail).toLowerCase(),
          ownerName: str(acc.data.ownerName || acc.data.ownerEmail, "Account Manager"),
          createdByEmail: str(acc.data.createdByEmail || acc.data.ownerEmail).toLowerCase(),
          createdByName: str(acc.data.createdByName || acc.data.ownerName, "Account Manager"),
          linkedProjectIds: Array.isArray(acc.data.linkedProjectIds)
            ? acc.data.linkedProjectIds.filter((x): x is string => typeof x === "string")
            : [],
        }))
      : [];

    const sharedAccountsSummary: OpsSnapshot["sharedAccounts"] = isSuper
      ? computeSharedAccountsAndProjects({
          accounts: fullAccountsForShared,
          projects: allProjectLikes,
          tasks: rawTaskDocs.map(
            (t): WorkspaceTaskLike => ({
              id: t.id,
              title: str(t.data.title),
              status: str(t.data.status, "assigned"),
              projectId: str(t.data.projectId) || null,
              accountId: str(t.data.accountId) || null,
              assignedBy: str(t.data.assignedBy) || null,
              assignedByEmail: str(t.data.assignedByEmail) || null,
              assignedByName: str(t.data.assignedByName) || null,
              createdBy: str(t.data.createdBy) || null,
              createdByEmail: str(t.data.createdByEmail) || null,
              createdByName: str(t.data.createdByName) || null,
            }),
          ),
        }).sharedAccounts.slice(0, 12).map((s) => ({
          name: s.displayName,
          owners: s.ownerEmails.map((e) => getAccountManagerProfile(e).name),
          reason:
            s.matchReason === "both"
              ? "same_account+shared_projects"
              : s.matchReason,
          sharedProjectsCount: s.sharedProjectIds.length,
          openTasks: s.openTasksCount,
          tasksByAm: Object.fromEntries(
            s.ownerEmails.map((e) => [getAccountManagerProfile(e).name, s.tasksByAm[e] ?? 0]),
          ),
        }))
      : undefined;

    const activeProjects = projectDocs
      .filter((p) => {
        const st = str(p.data.status, "active").toLowerCase();
        return st !== "completed" && st !== "archived";
      })
      .sort((a, b) => {
        if (!isOpsOnly) return 0;
        const aIn = ownedProjectIdSet.has(a.id) ? 0 : 1;
        const bIn = ownedProjectIdSet.has(b.id) ? 0 : 1;
        return aIn - bIn;
      })
      .slice(0, 30)
      .map((p) => {
        const pl = projectLikeById.get(p.id)!;
        const amProfiles = getProjectAmProfiles(pl, isSuper ? fullAccountsForShared : null);
        const projAccIds = getProjectAccountIds(pl);
        const safeAccountId = isOpsOnly
          ? projAccIds.find((id) => ownedAccountIdSet.has(id))
          : str(p.data.accountId) || projAccIds[0] || undefined;
        return {
          id: p.id,
          name: str(p.data.name, "Untitled"),
          client: str(p.data.clientName || p.data.client, "—"),
          status: str(p.data.status, "active"),
          accountId: safeAccountId || undefined,
          accountManager:
            amProfiles.length > 0
              ? amProfiles.map((a) => a.name).join(" + ")
              : str(p.data.accountManagerName || p.data.accountManagerEmail) || undefined,
          ...(isOpsOnly ? { inMyWorkspace: ownedProjectIdSet.has(p.id) } : {}),
          ...(amProfiles.length >= 2 ? { sharedWith: amProfiles.map((a) => a.name) } : {}),
        };
      });

    const pendingApprovalTasks: OpsSnapshot["pendingApprovalTasks"] = [];
    const overdueTasks: OpsSnapshot["overdueTasks"] = [];
    const openTasksList: NonNullable<OpsSnapshot["openTasksList"]> = [];
    const assignerCountMap = new Map<string, number>();
    let openTasks = 0;
    let assignedCount = 0;
    let inProgressCount = 0;
    let editCount = 0;
    let pendingApprovalCount = 0;
    let overdueCount = 0;
    let completedCount = 0;
    let returnedBySherifCount = 0;

    // Populate full non-serialized Ops records for tool calling (strictly RBAC-scoped)
    toolStore.workspaceAccounts = workspaceDocs.map((acc) => ({
      id: acc.id,
      name: str(acc.data.name, "Account"),
      industry: str(acc.data.industry),
      status: str(acc.data.status, "active"),
      priority: str(acc.data.priority, "normal"),
      ownerName: str(acc.data.ownerName || acc.data.ownerEmail, "Account Manager"),
      ownerEmail: str(acc.data.ownerEmail).toLowerCase(),
      linkedProjectIds: Array.isArray(acc.data.linkedProjectIds)
        ? acc.data.linkedProjectIds.filter((x): x is string => typeof x === "string")
        : [],
      contactName: str(acc.data.contactName),
      notes: str(acc.data.notes).slice(0, 300),
    }));

    toolStore.projects = projectDocs.map((p) => {
      const pl = projectLikeById.get(p.id)!;
      const amProfiles = getProjectAmProfiles(pl, isSuper ? fullAccountsForShared : null);
      const projAccIds = getProjectAccountIds(pl);
      const safeAccIds = isOpsOnly
        ? projAccIds.filter((id) => ownedAccountIdSet.has(id))
        : projAccIds;
      return {
        id: p.id,
        name: str(p.data.name, "Untitled"),
        clientName: str(p.data.clientName || p.data.client, "—"),
        status: str(p.data.status, "active"),
        description: str(p.data.description).slice(0, 500),
        accountIds: safeAccIds,
        accountManagerEmails: amProfiles.map((a) => a.email),
        accountManagerNames: amProfiles.map((a) => a.name),
        ...(isOpsOnly ? { inMyWorkspace: ownedProjectIdSet.has(p.id) } : {}),
      };
    });

    const projectNameById = new Map(toolStore.projects.map((p) => [p.id, p.name]));

    for (const t of taskDocs) {
      const status = str(t.data.status, "assigned");
      const title = str(t.data.title, "Untitled Task");
      const assignedIds: string[] = Array.isArray(t.data.assignedTo)
        ? t.data.assignedTo.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
        : typeof t.data.assignedTo === "string" && t.data.assignedTo.trim()
          ? [t.data.assignedTo.trim()]
          : [];
      const assignedWorkerNames =
        assignedIds.length > 0
          ? assignedIds.map((id) => workerNameById.get(id) ?? id)
          : str(t.data.assignedWorkerName)
            ? [str(t.data.assignedWorkerName)]
            : [];
      const assignee =
        str(t.data.assignedWorkerName) ||
        (assignedWorkerNames.length > 0 ? assignedWorkerNames.join(", ") : "Unassigned");
      const assignedByName = str(t.data.assignedByName || t.data.createdByName) || undefined;
      const assignedByEmail = str(t.data.assignedByEmail || t.data.createdByEmail).toLowerCase() || undefined;
      const assignedBy = assignedByName || assignedByEmail || undefined;
      if (assignedBy) {
        assignerCountMap.set(assignedBy, (assignerCountMap.get(assignedBy) ?? 0) + 1);
      }
      const projectId = str(t.data.projectId) || undefined;
      const project = str(t.data.projectName) || (projectId ? projectNameById.get(projectId) : undefined) || "General";
      const dueYmd = parseDueYmd(t.data.dueDate);
      const createdAtYmd = parseOptionalYmd(t.data.createdAt);
      const updatedAtYmd = parseOptionalYmd(t.data.updatedAt);
      const completedAtYmd = parseOptionalYmd(t.data.approvedAt) ?? parseOptionalYmd(t.data.completedAt);
      const assignedAtYmd = parseOptionalYmd(t.data.assignedAt);

      // Normalize briefItems (with legacy subtasks fallback)
      const rawBrief = Array.isArray(t.data.briefItems)
        ? t.data.briefItems
        : Array.isArray(t.data.subtasks)
          ? t.data.subtasks
          : [];
      const briefItems: AdminToolTaskBriefItem[] = [];
      for (const b of rawBrief) {
        if (typeof b === "string" && b.trim()) {
          briefItems.push({ title: b.trim() });
        } else if (b && typeof b === "object") {
          const rec = b as Record<string, unknown>;
          const bt = str(rec.title || rec.text);
          if (!bt) continue;
          const bl = str(rec.link || rec.url);
          const bd = str(rec.description || rec.note);
          briefItems.push({
            title: bt,
            ...(bl ? { link: bl } : {}),
            ...(bd ? { description: bd.slice(0, 260) } : {}),
          });
        }
      }

      // Normalize submissions
      const rawSubs = Array.isArray(t.data.submissions) ? t.data.submissions : [];
      const submissions: AdminToolTaskSubmission[] = [];
      for (const s of rawSubs) {
        if (!s || typeof s !== "object") continue;
        const rec = s as Record<string, unknown>;
        const st = str(rec.title || rec.fileName || "Submission");
        const sl = str(rec.fileLink || rec.link || rec.url);
        const sn = str(rec.note || rec.description);
        submissions.push({
          title: st,
          ...(sl ? { fileLink: sl } : {}),
          ...(sn ? { note: sn.slice(0, 240) } : {}),
          ...(str(rec.submittedByName) ? { submittedByName: str(rec.submittedByName) } : {}),
          ...(str(rec.submittedAt) ? { submittedAt: str(rec.submittedAt) } : {}),
        });
      }

      // Normalize file-specific Edits by Sherif (real TaskEditItem uses `notes` plural + `fileName` + `fileLink` + `createdAt`)
      const rawEdits = Array.isArray(t.data.edits) ? t.data.edits : [];
      const edits: AdminToolTaskEdit[] = [];
      for (const e of rawEdits) {
        if (!e || typeof e !== "object") continue;
        const rec = e as Record<string, unknown>;
        const note = str(rec.notes || rec.note || rec.editNote || rec.text);
        if (!note) continue;
        const fileLink = str(rec.fileLink || rec.link || rec.url);
        edits.push({
          ...(str(rec.fileName || rec.fileTitle) ? { fileName: str(rec.fileName || rec.fileTitle) } : {}),
          ...(fileLink ? { fileLink } : {}),
          note: note.slice(0, 320),
          resolved: rec.resolved === true,
          ...(str(rec.byName || rec.createdByName) ? { byName: str(rec.byName || rec.createdByName) } : {}),
          ...(str(rec.at || rec.createdAt) ? { at: str(rec.at || rec.createdAt) } : {}),
        });
      }

      const hasUnresolvedEdits = edits.some((e) => !e.resolved);
      const returnedBySherif =
        status !== "completed" && (t.data.returnedBySherif === true || hasUnresolvedEdits);

      const latestSubYmd = maxYmd(submissions.map((s) => parseOptionalYmd(s.submittedAt)));
      const latestEditYmd = maxYmd(edits.map((e) => parseOptionalYmd(e.at)));
      const activityYmd =
        maxYmd([completedAtYmd, updatedAtYmd, latestSubYmd, latestEditYmd, createdAtYmd, assignedAtYmd]) ??
        dueYmd ??
        undefined;

      toolStore.tasks.push({
        id: t.id,
        title,
        description: str(t.data.description).slice(0, 600),
        status,
        priority: str(t.data.priority, "medium"),
        department: str(t.data.department, "general"),
        dueDate: dueYmd,
        ...(createdAtYmd ? { createdAtYmd } : {}),
        ...(updatedAtYmd ? { updatedAtYmd } : {}),
        ...(completedAtYmd ? { completedAtYmd } : {}),
        ...(assignedAtYmd ? { assignedAtYmd } : {}),
        ...(activityYmd ? { activityYmd } : {}),
        assignedTo: assignedIds,
        assignedWorkerNames,
        ...(assignedByName ? { assignedByName } : {}),
        ...(assignedByEmail ? { assignedByEmail } : {}),
        ...(projectId ? { projectId } : {}),
        projectName: project,
        ...(str(t.data.accountId) ? { accountId: str(t.data.accountId) } : {}),
        briefItems,
        submissions,
        edits,
        returnedBySherif,
        ...(str(t.data.rejectionReason) ? { rejectionReason: str(t.data.rejectionReason).slice(0, 300) } : {}),
      });

      if (status === "completed") {
        completedCount += 1;
      } else {
        openTasks += 1;
        if (status === "assigned") assignedCount += 1;
        else if (status === "in-progress") inProgressCount += 1;
        else if (status === "edit") editCount += 1;
        if (returnedBySherif) returnedBySherifCount += 1;
        if (openTasksList.length < 15) {
          openTasksList.push({ id: t.id, title, status, assignee, assignedBy, project });
        }
      }

      if (status === "pending-approval") {
        pendingApprovalCount += 1;
        if (pendingApprovalTasks.length < 8) {
          pendingApprovalTasks.push({ id: t.id, title, assignee, assignedBy, project });
        }
      }

      if (status !== "completed" && dueYmd && dueYmd < todayCairoYmd) {
        overdueCount += 1;
        if (overdueTasks.length < 8) {
          overdueTasks.push({ id: t.id, title, assignee, assignedBy, dueDate: dueYmd });
        }
      }
    }

    const taskAssignerCounts = Array.from(assignerCountMap.entries())
      .map(([assigner, count]) => ({ assigner, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 8);

    const newSubs = submissionDocs.filter((s) => {
      const st = str(s.data.status);
      return !st || st === "new";
    });
    const latestSubmissions = [...submissionDocs]
      .sort((a, b) => (toMillisSafe(b.data.createdAt as Date | null) ?? 0) - (toMillisSafe(a.data.createdAt as Date | null) ?? 0))
      .slice(0, 6)
      .map((s) => ({
        id: s.id,
        name: str(s.data.name || s.data.fullName || s.data.clientName, "Lead"),
        company: str(s.data.company || s.data.businessName, ""),
        service: str(s.data.service || s.data.projectType, ""),
        status: str(s.data.status, "new"),
      }));

    const portalsRaw = portalsDoc?.data?.portals;
    const portalList = Array.isArray(portalsRaw) ? portalsRaw : [];
    const clientPortalsSummary = portalList.slice(0, 6).map((p) => {
      const rec = (p && typeof p === "object" ? p : {}) as Record<string, unknown>;
      const brand = str(rec.brandName || rec.clientName || rec.name, "Client Portal");
      const feedCount = Array.isArray(rec.feedPosts) ? rec.feedPosts.length : 0;
      const storiesCount = Array.isArray(rec.dailyStories) ? rec.dailyStories.length : 0;
      return `${brand} (${feedCount} posts, ${storiesCount} stories)`;
    });

    enrichRosterSpecialtiesFromTasks(approvedRoster, toolStore.tasks);

    ctx.ops = {
      projectsTotal: projectDocs.length,
      ...(isOpsOnly ? { myWorkspaceProjectsCount: ownedProjectIdSet.size } : {}),
      activeProjects,
      workspaceAccountsTotal: workspaceDocs.length,
      workspaceAccounts,
      ...(sharedAccountsSummary ? { sharedAccounts: sharedAccountsSummary } : {}),
      taskAssignerCounts,
      tasksTotal: taskDocs.length,
      openTasks,
      assignedCount,
      editCount,
      pendingApprovalCount,
      overdueCount,
      completedCount,
      returnedBySherifCount,
      pendingApprovalTasks,
      overdueTasks,
      openTasksList,
      inProgressCount,
      newSubmissionsCount: newSubs.length,
      latestSubmissions,
      clientPortalsCount: portalList.length,
      clientPortalsSummary,
      // Ops receives ONLY non-sensitive directory info (no hourlyRate/salary/HR records)
      approvedWorkerRoster: approvedRoster.slice(0, 60),
    };
  }

  if (canHr) {
    const todaySessionDocs = todaySessionsRes.status === "fulfilled" ? todaySessionsRes.value : [];
    const approvedOtDocs = approvedOtRes.status === "fulfilled" ? approvedOtRes.value : [];
    const pendingExDocs = pendingExceptionsRes.status === "fulfilled" ? pendingExceptionsRes.value : [];
    const reimbDocs = reimbursementsRes.status === "fulfilled" ? reimbursementsRes.value : [];
    const holidayDocs = holidaysRes.status === "fulfilled" ? holidaysRes.value : [];
    const penaltyDocs = penaltiesRes.status === "fulfilled" ? penaltiesRes.value : [];
    const payrollAdjDocs = payrollAdjustmentsRes.status === "fulfilled" ? payrollAdjustmentsRes.value : [];
    const hrSettingsDoc = hrSettingsRes.status === "fulfilled" ? hrSettingsRes.value : null;

    const hrSettingsMerged: HrSettings = {
      ...DEFAULT_HR_SETTINGS,
      ...((hrSettingsDoc?.data ?? {}) as Partial<HrSettings>),
    };
    const stdHours = hrSettingsMerged.standardHours || 8;
    const hrTodaySessions: AdminToolHrSessionRecord[] = [];

    const approvedTodayOtByWorker = new Map<string, number>();
    for (const r of approvedOtDocs) {
      if (str(r.data.status) !== "approved") continue;
      const d = str(r.data.exceptionDate || r.data.date).slice(0, 10);
      const wId = str(r.data.workerId);
      if (!wId || d !== todayCairoYmd) continue;
      const mins = num(r.data.lateMinutes ?? r.data.overtimeMinutes, 0);
      if (mins > 0) {
        approvedTodayOtByWorker.set(wId, (approvedTodayOtByWorker.get(wId) ?? 0) + mins);
      }
    }

    const liveOnlineWorkers: HrSnapshot["liveOnlineWorkers"] = [];
    const lateTodayWorkers: HrSnapshot["lateTodayWorkers"] = [];
    const idleTodayWorkers: string[] = [];
    let validTodaySessions = 0;

    for (const sDoc of todaySessionDocs) {
      const sData = { id: sDoc.id, ...sDoc.data } as SessionLike & {
        workerId?: string;
        workerName?: string;
        workerEmail?: string;
        staffRole?: string;
        presenceStatus?: string;
      };
      const wId = str(sData.workerId);
      const isApprovedWorker = Boolean(wId && approvedIdSet.has(wId));
      const isVerifiedStaff = isVerifiedAdminStaffSession(sDoc.data);
      if (!wId || (!isApprovedWorker && !isVerifiedStaff)) continue;
      const startMs = toMillisSafe(sData.startTime) ?? toMillisSafe(sData.loginTime);
      if (startMs == null) continue;
      validTodaySessions += 1;

      const staffBadge =
        isVerifiedStaff && isStaffShiftRole(sData.staffRole)
          ? getStaffRoleBadgeLabel(sData.staffRole)
          : null;
      const wName = str(sData.workerName) || workerNameById.get(wId) || str(sData.workerEmail) || wId;
      const dept = staffBadge
        ? staffBadge
        : allRoster.find((w) => w.id === wId)?.department || "general";
      const clockIn = formatCairoTime(startMs);
      const approvedOt = approvedTodayOtByWorker.get(wId) ?? 0;
      const ms = effectiveSessionWorkMs(sData, nowMs, {
        standardHours: stdHours,
        approvedOvertimeMinutes: approvedOt,
      });
      const hours = Math.round((ms / 3_600_000) * 10) / 10;
      const isIdle = Boolean(sData.isActive && sData.presenceStatus === "idle");
      const isLate = !isMissionSession(sData) && isLateTodayHtml(sData, hrSettingsMerged);

      hrTodaySessions.push({
        id: sDoc.id,
        workerId: wId,
        workerName: wName,
        department: dept,
        ...(staffBadge ? { staffRole: staffBadge } : {}),
        date: str(sDoc.data.date, todayCairoYmd),
        clockIn,
        isActive: Boolean(!isMissionSession(sData) && sData.isActive),
        idle: isIdle,
        late: isLate,
        hours,
        ...(str(sDoc.data.currentTaskTitle) ? { currentTaskTitle: str(sDoc.data.currentTaskTitle).slice(0, 120) } : {}),
      });

      if (!isMissionSession(sData) && sData.isActive) {
        liveOnlineWorkers.push({ name: wName, department: dept, idle: isIdle, hours, clockIn });
        if (isIdle) idleTodayWorkers.push(staffBadge ? `${wName} (${staffBadge})` : wName);
      }

      if (isLate) {
        lateTodayWorkers.push({
          name: staffBadge ? `${wName} (${staffBadge})` : wName,
          clockIn,
        });
      }
    }

    // Populate HR-only toolStore records (strictly NEVER populated for ops_admin!)
    toolStore.hrSettingsMerged = hrSettingsMerged;
    toolStore.hrTodaySessions = hrTodaySessions;
    toolStore.hrWorkers = allWorkerDocs.map((w) => ({
      id: w.id,
      name: workerFullName(w.data, w.id),
      email: str(w.data.email).toLowerCase(),
      department: str(w.data.department, "general"),
      role: str(w.data.role, "member"),
      status: str(w.data.status, "pending"),
      hireDate: parseDueYmd(w.data.hireDate || w.data.joiningDate),
      systemStartDate: parseDueYmd(w.data.systemStartDate || w.data.attendanceStartDate),
      hourlyRate: num(w.data.hourlyRate, 0),
      expectedSalary: num(w.data.expectedSalary || w.data.monthlySalary, 0),
      employmentType: str(w.data.employmentType, "full-time"),
    }));
    const mergedExById = new Map<string, FirestoreDocRecord>();
    for (const d of [...pendingExDocs, ...approvedOtDocs]) {
      mergedExById.set(d.id, d);
    }
    toolStore.hrExceptions = Array.from(mergedExById.values()).map((e) => ({
      id: e.id,
      workerId: str(e.data.workerId),
      workerName: str(e.data.workerName) || workerNameById.get(str(e.data.workerId)) || "Worker",
      type: str(e.data.type, "exception"),
      status: str(e.data.status, "pending"),
      date: str(e.data.exceptionDate || e.data.date, todayCairoYmd),
      ...(str(e.data.endDate) ? { endDate: str(e.data.endDate) } : {}),
      ...(num(e.data.lateMinutes ?? e.data.overtimeMinutes, 0) > 0
        ? { minutes: num(e.data.lateMinutes ?? e.data.overtimeMinutes, 0) }
        : {}),
      ...(num(e.data.leaveDays, 0) > 0 ? { leaveDays: num(e.data.leaveDays, 0) } : {}),
      ...(str(e.data.reason) ? { reason: str(e.data.reason).slice(0, 240) } : {}),
      ...(str(e.data.adminResponse) ? { adminResponse: str(e.data.adminResponse).slice(0, 240) } : {}),
    }));
    toolStore.hrReimbursements = reimbDocs.map((r) => ({
      id: r.id,
      workerId: str(r.data.workerId),
      workerName: str(r.data.workerName) || workerNameById.get(str(r.data.workerId)) || "Worker",
      type: str(r.data.type, "outdoor"),
      stage: str(r.data.stage, "review"),
      amount: num(r.data.amount, 0),
      ...(num(r.data.invoiceAmount, 0) > 0 ? { invoiceAmount: num(r.data.invoiceAmount, 0) } : {}),
      ...(num(r.data.approvedAmount, 0) > 0 ? { approvedAmount: num(r.data.approvedAmount, 0) } : {}),
      date: str(r.data.date, todayCairoYmd),
      purpose: str(r.data.purpose).slice(0, 200),
      ...(str(r.data.routeFrom) ? { routeFrom: str(r.data.routeFrom) } : {}),
      ...(str(r.data.routeTo) ? { routeTo: str(r.data.routeTo) } : {}),
    }));
    toolStore.hrPenalties = penaltyDocs.map((p) => ({
      id: p.id,
      workerId: str(p.data.workerId),
      workerName: str(p.data.workerName) || workerNameById.get(str(p.data.workerId)) || "Worker",
      type: str(p.data.type, "penalty"),
      amount: num(p.data.amount, 0),
      date: str(p.data.date, todayCairoYmd),
      reason: str(p.data.reason).slice(0, 220),
    }));
    toolStore.hrPayrollAdjustments = payrollAdjDocs.map((a) => ({
      id: a.id,
      workerId: str(a.data.workerId),
      workerName: str(a.data.workerName) || workerNameById.get(str(a.data.workerId)) || "Worker",
      type: str(a.data.type, "adjustment"),
      amount: num(a.data.amount, 0),
      date: str(a.data.date, todayCairoYmd),
      reason: str(a.data.reason).slice(0, 220),
      status: str(a.data.status, "applied"),
    }));

    const pendingReimbs = reimbDocs.filter((r) => {
      const st = str(r.data.stage);
      return st === "pre_approval" || st === "review";
    });

    const pendingWorkers = allRoster
      .filter((w) => w.status === "pending")
      .slice(0, 10)
      .map((w) => ({ id: w.id, name: w.name, department: w.department, role: w.role }));

    ctx.hr = {
      approvedWorkersCount: approvedRoster.length,
      pendingWorkersCount: allRoster.filter((w) => w.status === "pending").length,
      pendingWorkers,
      approvedWorkerRoster: approvedRoster.slice(0, 60),
      todaySessionsCount: validTodaySessions,
      liveOnlineWorkers: liveOnlineWorkers.slice(0, 20),
      lateTodayWorkers: lateTodayWorkers.slice(0, 15),
      idleTodayWorkers: idleTodayWorkers.slice(0, 15),
      pendingExceptionsCount: pendingExDocs.length,
      pendingExceptions: pendingExDocs.slice(0, 10).map((e) => ({
        id: e.id,
        workerId: str(e.data.workerId),
        workerName: str(e.data.workerName) || workerNameById.get(str(e.data.workerId)) || "Worker",
        type: str(e.data.type, "exception"),
        date: str(e.data.exceptionDate || e.data.date, todayCairoYmd),
        minutes: num(e.data.lateMinutes ?? e.data.overtimeMinutes, 0) || undefined,
      })),
      pendingReimbursementsCount: pendingReimbs.length,
      pendingReimbursements: pendingReimbs.slice(0, 8).map((r) => ({
        id: r.id,
        workerName: str(r.data.workerName) || workerNameById.get(str(r.data.workerId)) || "Worker",
        type: str(r.data.type, "outdoor"),
        stage: str(r.data.stage, "review"),
        amount: num(r.data.amount, 0),
      })),
      holidaysCount: holidayDocs.length,
      penaltiesCount: penaltyDocs.length,
      hrSettings: {
        standardHours: stdHours,
        shiftStartTime: policyConfigFromSettings(hrSettingsMerged).shiftStartTime,
        lateCutoffTime: policyConfigFromSettings(hrSettingsMerged).lateCutoffTime,
        graceMinutes: hrSettingsMerged.gracePeriodMinutes ?? 60,
        weekendDays: hrSettingsMerged.weekendDays ?? [5, 6],
        policy2026Enabled: hrSettingsMerged.policy2026Enabled !== false,
      },
      policySummary: buildPolicySummary(hrSettingsMerged),
    };
  }

  if (isSuper) {
    const actItems = activityRes.status === "fulfilled" ? activityRes.value : [];
    ctx.recentActivity = actItems.slice(0, 6).map((a) => ({
      action: a.action,
      entity: a.entity,
      label: a.label,
    }));
  }

  return ctx;
}

/**
 * Serializes the role-scoped workspace context into a compact prompt block
 * strictly bounded to `<= maxChars` (default 5,500 chars, safely below Groq's 8K TPM ceiling).
 */
export function serializeAdminContext(ctx: AdminAiWorkspaceContext, maxChars = 5_500): string {
  const lines: string[] = [
    `Date (Africa/Cairo): ${ctx.todayCairoYmd} ${ctx.cairoTimeLabel} | Admin Role: ${ctx.role} | Current Page: ${ctx.pathname}`,
  ];

  if (ctx.ops) {
    const o = ctx.ops;
    const isOpsOnly = ctx.role === "ops_admin";
    const pendingCount = o.pendingApprovalCount ?? o.pendingApprovalTasks.length;
    const totalOverdue = o.overdueCount ?? o.overdueTasks.length;
    const stageBreakdown = `assigned:${o.assignedCount ?? 0}, in-progress:${o.inProgressCount}, edit(AM Edit):${o.editCount ?? 0}, pending-approval(Review by Sherif):${pendingCount}, completed:${o.completedCount ?? 0}, returnedBySherif:${o.returnedBySherifCount ?? 0}`;
    lines.push(
      isOpsOnly
        ? `[MY WORKSPACE] My Accounts: ${o.workspaceAccountsTotal}. Projects: ${o.myWorkspaceProjectsCount ?? o.projectsTotal} in my workspace / ${o.projectsTotal} studio total (${o.activeProjects.length} active). My Tasks: ${o.tasksTotal} total, ${o.openTasks} open (${stageBreakdown}), ${totalOverdue} overdue.`
        : `[OPS] Workspace Accounts: ${o.workspaceAccountsTotal}. Projects: ${o.projectsTotal} total, ${o.activeProjects.length} active. Tasks: ${o.tasksTotal} total, ${o.openTasks} open (${stageBreakdown}), ${totalOverdue} overdue. New client submissions: ${o.newSubmissionsCount}. Client portals: ${o.clientPortalsCount}.`,
    );
    if (o.workspaceAccounts.length > 0) {
      lines.push(
        `AM Workspaces (who works on what): ${o.workspaceAccounts
          .slice(0, 16)
          .map((a) => `${a.name} -> AM: ${a.ownerName} [${a.status}, ${a.linkedProjectsCount} proj] [id:${a.id}]`)
          .join("; ")}`,
      );
    }
    if (!isOpsOnly && o.sharedAccounts && o.sharedAccounts.length > 0) {
      lines.push(
        `Shared Accounts (Both AMs working together): ${o.sharedAccounts
          .slice(0, 8)
          .map((s) => `${s.name} (${s.owners.join(" + ")}, ${s.reason}, ${s.sharedProjectsCount} shared proj, ${s.openTasks} open)`)
          .join("; ")}`,
      );
    }
    if (o.taskAssignerCounts.length > 0) {
      lines.push(
        `Tasks Assigned By: ${o.taskAssignerCounts.map((x) => `${x.assigner} (${x.count})`).join(", ")}`,
      );
    }
    if (o.activeProjects.length > 0) {
      lines.push(
        `Active Projects: ${o.activeProjects
          .slice(0, 25)
          .map((p) => {
            const scopeTag = isOpsOnly
              ? p.inMyWorkspace
                ? " [in_my_workspace]"
                : " [studio]"
              : "";
            const sharedTag = p.sharedWith && p.sharedWith.length >= 2 ? `, Shared:${p.sharedWith.join("+")}` : "";
            return `${p.name} (${p.client}${p.accountManager ? `, AM:${p.accountManager}` : ""}${sharedTag}, ${p.status})${scopeTag} [id:${p.id}]`;
          })
          .join("; ")}`,
      );
    }
    if (o.pendingApprovalTasks.length > 0) {
      lines.push(
        `Pending-Approval Tasks: ${o.pendingApprovalTasks
          .slice(0, 6)
          .map((t) => `"${t.title}" -> ${t.assignee}${t.assignedBy ? ` (assigned by ${t.assignedBy})` : ""} (${t.project}) [id:${t.id}]`)
          .join("; ")}`,
      );
    }
    if (o.overdueTasks.length > 0) {
      lines.push(
        `Overdue Tasks: ${o.overdueTasks
          .slice(0, 6)
          .map((t) => `"${t.title}" (${t.assignee}${t.assignedBy ? `, by ${t.assignedBy}` : ""}, due ${t.dueDate}) [id:${t.id}]`)
          .join("; ")}`,
      );
    }
    if (o.openTasksList && o.openTasksList.length > 0) {
      const seenTaskIds = new Set([
        ...o.pendingApprovalTasks.map((t) => t.id),
        ...o.overdueTasks.map((t) => t.id),
      ]);
      const extraOpen = o.openTasksList.filter((t) => !seenTaskIds.has(t.id)).slice(0, 6);
      if (extraOpen.length > 0) {
        lines.push(
          `Open Tasks: ${extraOpen
            .map((t) => `"${t.title}" [${t.status}] (${t.assignee}, ${t.project}) [id:${t.id}]`)
            .join("; ")}`,
        );
      }
    }
    if (o.latestSubmissions.length > 0) {
      lines.push(
        `Latest Client Leads: ${o.latestSubmissions
          .slice(0, 5)
          .map((s) => `${s.name}${s.company ? `/${s.company}` : ""} [${s.status}]`)
          .join("; ")}`,
      );
    }
    if (o.clientPortalsSummary.length > 0) {
      lines.push(`Client Portals: ${o.clientPortalsSummary.join("; ")}`);
    }
    if (!ctx.hr && o.approvedWorkerRoster.length > 0) {
      lines.push(
        `Team Directory (approved): ${o.approvedWorkerRoster
          .slice(0, 60)
          .map(
            (w) =>
              `${w.name} (${w.department}${w.role && w.role !== "member" ? ` / ${w.role}` : ""}${w.specialties && w.specialties.length > 0 ? ` — ${w.specialties.join(", ")}` : ""}) [id:${w.id}]`,
          )
          .join(", ")}`,
      );
    }
  }

  if (ctx.hr) {
    const h = ctx.hr;
    lines.push(
      `[HR] Workers: ${h.approvedWorkersCount} approved, ${h.pendingWorkersCount} pending. Today sessions: ${h.todaySessionsCount}, live online: ${h.liveOnlineWorkers.length}, idle: ${h.idleTodayWorkers.length}, late: ${h.lateTodayWorkers.length}. Pending exceptions: ${h.pendingExceptionsCount}. Pending reimbursements: ${h.pendingReimbursementsCount}. Holidays: ${h.holidaysCount ?? 0}. Penalties: ${h.penaltiesCount ?? 0}.`,
    );
    if (h.liveOnlineWorkers.length > 0) {
      lines.push(
        `Live Online Today: ${h.liveOnlineWorkers
          .slice(0, 12)
          .map((w) => `${w.name} (${w.department}, in ${w.clockIn}, ${w.hours}h${w.idle ? ", IDLE" : ""})`)
          .join("; ")}`,
      );
    }
    if (h.lateTodayWorkers.length > 0) {
      lines.push(
        `Late Today: ${h.lateTodayWorkers.slice(0, 10).map((w) => `${w.name} (${w.clockIn})`).join(", ")}`,
      );
    }
    if (h.pendingWorkers.length > 0) {
      lines.push(
        `Pending Workers: ${h.pendingWorkers.slice(0, 6).map((w) => `${w.name} (${w.department}) [id:${w.id}]`).join(", ")}`,
      );
    }
    if (h.pendingExceptions.length > 0) {
      lines.push(
        `Pending Exceptions: ${h.pendingExceptions
          .slice(0, 8)
          .map((e) => `${e.workerName}: ${e.type}${e.minutes ? ` ${e.minutes}m` : ""} on ${e.date} [id:${e.id}, workerId:${e.workerId}]`)
          .join("; ")}`,
      );
    }
    if (h.pendingReimbursements.length > 0) {
      lines.push(
        `Pending Reimbursements: ${h.pendingReimbursements
          .slice(0, 6)
          .map((r) => `${r.workerName}: ${r.type} ${r.amount} EGP (${r.stage})`)
          .join("; ")}`,
      );
    }
    if (h.approvedWorkerRoster.length > 0) {
      lines.push(
        `Approved Roster: ${h.approvedWorkerRoster
          .slice(0, 60)
          .map(
            (w) =>
              `${w.name} (${w.department}${w.role && w.role !== "member" ? ` / ${w.role}` : ""}${w.specialties && w.specialties.length > 0 ? ` — ${w.specialties.join(", ")}` : ""}) [id:${w.id}]`,
          )
          .join(", ")}`,
      );
    }
    lines.push(h.policySummary);
  }

  if (ctx.recentActivity && ctx.recentActivity.length > 0) {
    lines.push(
      `Recent Activity: ${ctx.recentActivity
        .slice(0, 5)
        .map((a) => `${a.action} ${a.entity}: ${a.label}`)
        .join("; ")}`,
    );
  }

  const joined = lines.join("\n");
  if (joined.length <= maxChars) return joined;
  return `${joined.slice(0, maxChars - 18)}\n...(truncated)`;
}
