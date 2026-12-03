"use client";

import { collection, doc, getDoc, getDocs, query, where } from "firebase/firestore";
import { db } from "@/lib/firebase";
import type {
  AdminAiGenerateReportDraft,
  AdminAiReportPeriod,
  AdminAiReportType,
} from "@/lib/admin/adminAiTypes";
import {
  filterTasksByDateWindow,
  formatReportPeriodLabel,
  parseDateRangeFromText,
  resolveReportDateWindow,
  resolveTaskProjectName,
  type ResolvedReportDateWindow,
} from "@/lib/admin/bilingualMatch";
export {
  filterTasksByDateWindow,
  formatReportPeriodLabel,
  resolveReportDateWindow,
  resolveTaskProjectName,
  type ResolvedReportDateWindow,
};
import type { AdminRole } from "@/lib/admin/nav";
import {
  cairoEndOfDayMs,
  cairoStartOfDayMs,
  cairoYmd,
  formatCairoTime,
} from "@/lib/admin/cairoTime";
import {
  DEFAULT_HR_SETTINGS,
  calculateAttendancePolicy,
  computePayrollForWorker,
  getHrDateRange,
  sessionDateYmd,
  workerSessionsInRange,
  type ApprovedOvertimeItem,
  type HolidayItem,
  type HrDateRangeKey,
  type HrSettings,
  type PayrollAdjustment,
  type SessionForHr,
} from "@/lib/admin/hrReports";
import type { PermissionLedgerEntry } from "@/lib/admin/hrPolicy2026";
import { isVerifiedAdminStaffSession } from "@/lib/admin/staffShiftLifecycle";
import { resolveTaskAssigner } from "@/lib/admin/taskAttribution";
import {
  WORKSPACE_ACCOUNTS_COLLECTION,
  computeAmWorkloads,
  computeSharedAccountsAndProjects,
  isProjectManagedByAm,
  summarizeTaskAssigners,
  type WorkspaceAccount,
  type WorkspaceProjectLike,
  type WorkspaceTaskLike,
} from "@/lib/admin/workspace";
import { ARC_DEFAULT_PORTAL, type ClientRolloutPortal } from "@/lib/admin/clientPortalTypes";
import { getWorkerDisplayName, parseDate } from "@/components/admin/projects/types";

export interface AiReportChartSegment {
  label: string;
  value: number;
  displayValue?: string;
  color: string;
}

export interface AiReportChartSpec {
  id: string;
  kind: "donut" | "bar";
  title: string;
  subtitle?: string;
  centerValue?: string;
  centerLabel?: string;
  segments: AiReportChartSegment[];
}

export interface AiReportKpi {
  label: string;
  value: string;
  tone?: "default" | "emerald" | "amber" | "red" | "sky";
}

export interface AiReportBreakdownItem {
  label: string;
  sublabel?: string;
  value: number;
  maxValue?: number;
  displayValue: string;
  tone?: "default" | "emerald" | "amber" | "red" | "sky";
  badges?: string[];
}

export interface AiBuiltReport {
  reportType: AdminAiReportType;
  title: string;
  subtitle: string;
  periodLabel: string;
  generatedAt: string;
  kpis: AiReportKpi[];
  charts?: AiReportChartSpec[];
  breakdownTitle?: string;
  breakdowns?: AiReportBreakdownItem[];
  headers: string[];
  rows: (string | number)[][];
  csvFilename: string;
  markdownSummary: string;
}

function parseYmdSafe(val: unknown): string | null {
  if (typeof val === "string" && /^\d{4}-\d{2}-\d{2}/.test(val.trim())) {
    return val.trim().slice(0, 10);
  }
  const dt = parseDate(val);
  return dt ? cairoYmd(dt) : null;
}

function pickLatestYmd(candidates: Array<string | null | undefined>): string | null {
  let best: string | null = null;
  for (const c of candidates) {
    if (!c || !/^\d{4}-\d{2}-\d{2}$/.test(c)) continue;
    if (!best || c > best) best = c;
  }
  return best;
}

const HR_REPORTS = new Set<AdminAiReportType>([
  "attendance",
  "payroll",
  "exceptions_reimbursements",
]);
const OPS_REPORTS = new Set<AdminAiReportType>(["projects_tasks", "am_workload"]);
const SUPER_ONLY_REPORTS = new Set<AdminAiReportType>([
  "executive_overview",
  "client_leads_portals",
]);

function str(v: unknown, fallback = ""): string {
  return typeof v === "string" ? v.trim() : fallback;
}

function extractTaskActivitySummary(
  data: Record<string, unknown>,
  status: string,
  dueYmd: string,
): {
  completedYmd: string | null;
  activityDates: string[];
  activityYmd: string;
} {
  const approvedAtYmd = parseYmdSafe(data.approvedAt);
  const completedAtYmd = parseYmdSafe(data.completedAt);
  const completedYmd = approvedAtYmd ?? completedAtYmd ?? null;
  const updatedAtYmd = parseYmdSafe(data.updatedAt);
  const createdAtYmd = parseYmdSafe(data.createdAt);
  const assignedAtYmd = parseYmdSafe(data.assignedAt);
  const rawSubs = Array.isArray(data.submissions) ? data.submissions : [];
  const subYmds = rawSubs
    .map((s) =>
      s && typeof s === "object" ? parseYmdSafe((s as Record<string, unknown>).submittedAt) : null,
    )
    .filter((x): x is string => Boolean(x));
  const rawEdits = Array.isArray(data.edits) ? data.edits : [];
  const editYmds = rawEdits
    .map((e) =>
      e && typeof e === "object"
        ? parseYmdSafe((e as Record<string, unknown>).at ?? (e as Record<string, unknown>).createdAt)
        : null,
    )
    .filter((x): x is string => Boolean(x));
  const activityDates = [
    approvedAtYmd,
    completedAtYmd,
    updatedAtYmd,
    ...subYmds,
    ...editYmds,
    createdAtYmd,
    assignedAtYmd,
  ].filter((x): x is string => Boolean(x));
  const activityYmd =
    (status === "completed" ? completedYmd : null) ??
    pickLatestYmd(activityDates) ??
    (dueYmd !== "—" ? dueYmd : "—");
  return { completedYmd, activityDates, activityYmd };
}

function formatStatusLabel(s: string): string {
  return s === "pending-approval" ? "Review by Sherif" : s === "edit" ? "AM Edit" : s || "assigned";
}

function num(v: unknown, fallback = 0): number {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
}

function resolvePeriodDates(
  period: AdminAiReportPeriod | undefined,
  settings: HrSettings,
  customStart?: string,
  customEnd?: string,
  lastDays?: number,
  title?: string,
): { start: Date; end: Date; label: string } {
  const todayYmd = cairoYmd();
  const hasExplicitOrTitleRange = Boolean(
    customStart ||
      customEnd ||
      (typeof lastDays === "number" && Number.isFinite(lastDays) && lastDays >= 1) ||
      (period !== "all" && title && parseDateRangeFromText(title, todayYmd)),
  );
  if (hasExplicitOrTitleRange) {
    const win = resolveReportDateWindow(
      { period, startDate: customStart, endDate: customEnd, lastDays, title },
      todayYmd,
    );
    if (win) {
      return {
        start: new Date(cairoStartOfDayMs(win.fromDate)),
        end: new Date(cairoEndOfDayMs(win.toDate)),
        label: formatReportPeriodLabel(win, win.label),
      };
    }
  }
  const key: HrDateRangeKey =
    period === "today" || period === "week" || period === "month" || period === "cycle"
      ? period
      : period === "all"
        ? "year"
        : "cycle";
  const r = getHrDateRange(key, settings);
  const startYmd = cairoYmd(r.start);
  const endYmd = cairoYmd(r.end);
  const nameMap: Record<AdminAiReportPeriod, string> = {
    today: `Today (${startYmd})`,
    week: `Last 7 Days (${startYmd} → ${endYmd})`,
    cycle: `Payroll Cycle (${startYmd} → ${endYmd})`,
    month: `Current Month (${startYmd} → ${endYmd})`,
    all: `All / Full Year (${startYmd} → ${endYmd})`,
  };
  return { start: r.start, end: r.end, label: nameMap[period ?? "cycle"] };
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function formatMoney(n: number): string {
  return `${Math.round(n).toLocaleString("en-US")} EGP`;
}

function buildMarkdownSummary(
  title: string,
  periodLabel: string,
  kpis: AiReportKpi[],
  headers: string[],
  rows: (string | number)[][],
): string {
  const lines: string[] = [
    `# ${title}`,
    `Period: ${periodLabel}`,
    "",
    "## Key Metrics",
    ...kpis.map((k) => `- **${k.label}:** ${k.value}`),
    "",
    `## Preview (${Math.min(rows.length, 15)} of ${rows.length} rows)`,
  ];
  if (rows.length > 0) {
    lines.push(`| ${headers.join(" | ")} |`);
    lines.push(`| ${headers.map(() => "---").join(" | ")} |`);
    for (const r of rows.slice(0, 15)) {
      lines.push(`| ${r.map((c) => String(c ?? "").replace(/\|/g, "/")).join(" | ")} |`);
    }
  } else {
    lines.push("_No matching rows in this period._");
  }
  return lines.join("\n");
}

/**
 * Generates a live, strictly role-scoped report directly from Firestore
 * reusing MFT's canonical HR-POL-2026 & Workspace calculators.
 */
export async function buildAdminAiReport(params: {
  draft: AdminAiGenerateReportDraft;
  role: AdminRole;
  actorEmail?: string | null;
}): Promise<AiBuiltReport> {
  const { draft, role } = params;
  const cleanEmail = (params.actorEmail || "").trim().toLowerCase();
  const reportType = draft.reportType;
  const todayYmd = cairoYmd();
  const generatedAt = `${todayYmd} ${formatCairoTime(Date.now())} Cairo`;

  // Strict RBAC guard before touching any Firestore collection
  if (SUPER_ONLY_REPORTS.has(reportType) && role !== "super_admin") {
    throw new Error("Executive overview and leads/portals reports are restricted to Super Admin.");
  }
  if (role === "ops_admin" && HR_REPORTS.has(reportType)) {
    throw new Error("HR & Payroll reports are restricted to HR Admin and Super Admin.");
  }
  if (role === "hr_admin" && OPS_REPORTS.has(reportType)) {
    throw new Error("Operations & Account Manager reports are restricted to Account Managers and Super Admin.");
  }

  /* ──────────────── A. EXECUTIVE OVERVIEW (SUPER ADMIN ONLY) ──────────────── */
  if (reportType === "executive_overview") {
    const [hrSnap, workersSnap, sessionsSnap, exSnap, reimbSnap, adjSnap, tasksSnap, projectsSnap, subsSnap] =
      await Promise.all([
        getDoc(doc(db, "settings", "hr")).catch(() => null),
        getDocs(collection(db, "workers")),
        getDocs(collection(db, "workSessions")),
        getDocs(collection(db, "exceptionRequests")).catch(() => null),
        getDocs(collection(db, "reimbursements")).catch(() => null),
        getDocs(collection(db, "payrollAdjustments")).catch(() => null),
        getDocs(collection(db, "tasks")),
        getDocs(collection(db, "projects")),
        getDocs(collection(db, "submissions")).catch(() => null),
      ]);

    const settings: HrSettings = {
      ...DEFAULT_HR_SETTINGS,
      ...((hrSnap?.data() ?? {}) as Partial<HrSettings>),
    };
    const { start, end, label: periodLabel } = resolvePeriodDates(
      draft.period ?? "month",
      settings,
      draft.startDate,
      draft.endDate,
      draft.lastDays,
      draft.title,
    );
    const startYmd = cairoYmd(start);
    const endYmd = cairoYmd(end);

    const workers: Array<{ id: string; name: string; dept: string; hourlyRate: number; startDate: string | null }> = [];
    workersSnap.forEach((d) => {
      const data = d.data();
      if (data.status && data.status !== "approved") return;
      const hourlyRate =
        typeof data.hourlyRate === "number" && data.hourlyRate > 0
          ? data.hourlyRate
          : Number(data.expectedSalary) > 0
            ? Number(data.expectedSalary) / (22 * (settings.standardHours || 8))
            : settings.defaultHourlyRate;
      workers.push({
        id: d.id,
        name: getWorkerDisplayName({
          id: d.id,
          firstName: str(data.firstName),
          lastName: str(data.lastName),
          email: str(data.email),
        }),
        dept: str(data.department, "general"),
        hourlyRate,
        startDate: str(data.attendanceStartDate || data.hireDate) || null,
      });
    });
    workers.sort((a, b) => a.name.localeCompare(b.name));

    const allSessions: SessionForHr[] = [];
    sessionsSnap.forEach((d) => {
      const data = d.data();
      if (isVerifiedAdminStaffSession(data)) return;
      allSessions.push({ id: d.id, ...(data as Record<string, unknown>) } as SessionForHr);
    });

    const otByWorker = new Map<string, ApprovedOvertimeItem[]>();
    exSnap?.forEach((d) => {
      const data = d.data();
      if (str(data.type) === "overtime" && str(data.status) === "approved") {
        const wId = str(data.workerId);
        const dt = str(data.exceptionDate || data.date).slice(0, 10);
        const mins = num(data.lateMinutes ?? data.overtimeMinutes, 0);
        if (wId && dt && mins > 0) {
          const list = otByWorker.get(wId) ?? [];
          list.push({ date: dt, minutes: mins });
          otByWorker.set(wId, list);
        }
      }
    });

    const adjByWorker = new Map<string, PayrollAdjustment[]>();
    adjSnap?.forEach((d) => {
      const data = d.data();
      if (str(data.status) === "cancelled") return;
      const wId = str(data.workerId);
      if (!wId) return;
      const list = adjByWorker.get(wId) ?? [];
      list.push({
        id: d.id,
        workerId: wId,
        type: str(data.type, "bonus") as PayrollAdjustment["type"],
        amount: num(data.amount, 0),
        date: str(data.date, todayYmd),
        reason: str(data.reason),
      });
      adjByWorker.set(wId, list);
    });
    reimbSnap?.forEach((d) => {
      const data = d.data();
      if (str(data.stage) !== "approved" || data.payoutMethod === "instant_transfer") return;
      const dt = str(data.date || data.createdAt, todayYmd).slice(0, 10);
      if (dt < startYmd || dt > endYmd) return;
      const wId = str(data.workerId);
      const amt = num(data.approvedAmount ?? data.invoiceAmount ?? data.amount, 0);
      if (!wId || amt <= 0) return;
      const list = adjByWorker.get(wId) ?? [];
      list.push({ id: `reimb_${d.id}`, workerId: wId, type: "allowance", amount: amt, date: dt, reason: str(data.purpose, "Expense") });
      adjByWorker.set(wId, list);
    });

    // Period tasks & stage breakdown
    const execTaskWindow: ResolvedReportDateWindow | null =
      draft.period === "all" && !draft.startDate && !draft.endDate && !draft.lastDays
        ? null
        : { fromDate: startYmd, toDate: endYmd, label: periodLabel };
    const stageCounts = { completed: 0, "pending-approval": 0, edit: 0, "in-progress": 0, assigned: 0 };
    const tasksDoneByWorker = new Map<string, number>();
    const tasksOpenByWorker = new Map<string, number>();
    const execTaskItems: Array<{
      status: string;
      completedYmd: string | null;
      activityDates: string[];
      activityYmd: string;
      dueYmd: string;
      assignees: string[];
    }> = [];
    tasksSnap.forEach((d) => {
      const data = d.data() as Record<string, unknown>;
      const st = str(data.status, "assigned");
      const dueYmd = parseYmdSafe(data.dueDate) ?? "—";
      const act = extractTaskActivitySummary(data, st, dueYmd);
      const assignees = Array.isArray(data.assignedTo)
        ? data.assignedTo.map(String)
        : typeof data.assignedTo === "string"
          ? [data.assignedTo]
          : [];
      execTaskItems.push({
        status: st,
        completedYmd: act.completedYmd,
        activityDates: act.activityDates,
        activityYmd: act.activityYmd,
        dueYmd,
        assignees,
      });
    });
    for (const item of filterTasksByDateWindow(execTaskItems, execTaskWindow)) {
      if (item.status in stageCounts) stageCounts[item.status as keyof typeof stageCounts] += 1;
      for (const wid of item.assignees) {
        if (item.status === "completed") tasksDoneByWorker.set(wid, (tasksDoneByWorker.get(wid) ?? 0) + 1);
        else tasksOpenByWorker.set(wid, (tasksOpenByWorker.get(wid) ?? 0) + 1);
      }
    }

    let activeProjects = 0;
    projectsSnap.forEach((d) => {
      if (str(d.data().status, "active") === "active") activeProjects += 1;
    });
    let newLeads = 0;
    subsSnap?.forEach((d) => {
      const data = d.data();
      const st = str(data.status, "new");
      if (st && st !== "new") return;
      if (execTaskWindow) {
        const dt = parseYmdSafe(data.submittedAt ?? data.timestamp ?? data.createdAt);
        if (!dt || dt < execTaskWindow.fromDate || dt > execTaskWindow.toDate) return;
      }
      newLeads += 1;
    });

    const headers = [
      "Worker",
      "Department",
      "Days Worked",
      "Hours",
      "Late Days",
      "Tasks Done",
      "Open Tasks",
      "Net Pay (EGP)",
    ];
    const rows: (string | number)[][] = [];
    let totalHours = 0;
    let totalNetPay = 0;
    const workerBarSegments: AiReportChartSegment[] = [];

    for (const w of workers) {
      const ws = workerSessionsInRange(allSessions, w.id, start, end);
      let hrs = 0;
      let lateDays = 0;
      const days = new Set<string>();
      for (const s of ws) {
        const dk = sessionDateYmd(s);
        if (dk) days.add(dk);
        const pol = calculateAttendancePolicy(s, settings);
        hrs += pol.totalHours;
        if (pol.isLate) lateDays += 1;
      }
      const pay = computePayrollForWorker(ws, w.hourlyRate, start, end, {
        weekendDays: settings.weekendDays,
        holidays: [],
        settings,
        adjustments: adjByWorker.get(w.id) ?? [],
        approvedOvertime: otByWorker.get(w.id) ?? [],
        workerStartDate: w.startDate,
        capAtToday: true,
      });
      const roundedH = round1(hrs);
      const net = Math.round(pay.netPayable);
      const doneT = tasksDoneByWorker.get(w.id) ?? 0;
      const openT = tasksOpenByWorker.get(w.id) ?? 0;
      totalHours += roundedH;
      totalNetPay += net;
      rows.push([w.name, w.dept, days.size, roundedH, lateDays, doneT, openT, net]);
      workerBarSegments.push({
        label: w.name.split(" ")[0] || w.name,
        value: roundedH,
        displayValue: `${roundedH}h · ${doneT} done`,
        color: lateDays > 2 ? "#f59e0b" : "#6366f1",
      });
    }

    const totalTasksInPeriod = Object.values(stageCounts).reduce((a, b) => a + b, 0);
    const title = draft.title || "Executive Operations & HR Overview";
    const kpis: AiReportKpi[] = [
      { label: "Active Projects", value: `${activeProjects}/${projectsSnap.size}`, tone: "sky" },
      { label: "Tasks Completed", value: `${stageCounts.completed}/${totalTasksInPeriod}`, tone: "emerald" },
      { label: "Review by Sherif", value: String(stageCounts["pending-approval"]), tone: stageCounts["pending-approval"] > 0 ? "amber" : "emerald" },
      { label: "Total Hours", value: `${round1(totalHours)}h`, tone: "sky" },
      { label: "Net Payroll", value: formatMoney(totalNetPay), tone: "emerald" },
      { label: "New Leads", value: String(newLeads), tone: newLeads > 0 ? "amber" : "default" },
    ];

    const charts: AiReportChartSpec[] = [
      {
        id: "exec_task_pipeline",
        kind: "donut",
        title: "Task Pipeline in Period",
        centerValue: String(totalTasksInPeriod),
        centerLabel: "Tasks",
        segments: [
          { label: "Completed", value: stageCounts.completed, color: "#10b981" },
          { label: "Review by Sherif", value: stageCounts["pending-approval"], color: "#f59e0b" },
          { label: "AM Edit", value: stageCounts.edit, color: "#8b5cf6" },
          { label: "In Progress", value: stageCounts["in-progress"], color: "#0ea5e9" },
          { label: "Assigned", value: stageCounts.assigned, color: "#64748b" },
        ],
      },
      {
        id: "exec_staff_hours",
        kind: "bar",
        title: "Staff Hours & Delivery",
        subtitle: "Hours logged per team member",
        segments: [...workerBarSegments].sort((a, b) => b.value - a.value).slice(0, 8),
      },
    ];

    const maxScore = Math.max(1, ...rows.map((r) => Number(r[3] || 0)));
    const breakdowns: AiReportBreakdownItem[] = [...rows]
      .sort((a, b) => Number(b[3] || 0) - Number(a[3] || 0))
      .map((r) => ({
        label: String(r[0]),
        sublabel: String(r[1]),
        value: Number(r[3] || 0),
        maxValue: maxScore,
        displayValue: `${r[3]}h · ${r[5]} done`,
        tone: Number(r[4] || 0) > 2 ? "amber" : "emerald",
        badges: [
          `${r[2]}d`,
          ...(Number(r[4]) > 0 ? [`${r[4]} late`] : ["0 late"]),
          formatMoney(Number(r[7] || 0)),
        ],
      }));

    return {
      reportType,
      title,
      subtitle: "Combined Executive Operations, HR Attendance & Payroll",
      periodLabel,
      generatedAt,
      kpis,
      charts,
      breakdownTitle: "Team Executive Scorecard",
      breakdowns,
      headers,
      rows,
      csvFilename: `mft-executive-overview-${todayYmd}.csv`,
      markdownSummary: buildMarkdownSummary(title, periodLabel, kpis, headers, rows),
    };
  }

  /* ──────────────── B. WORKER SCORECARD (RBAC-SCOPED ALL ROLES) ──────────────── */
  if (reportType === "worker_scorecard") {
    const isOpsOnly = role === "ops_admin";
    const [workersSnap, tasksSnap, hrSnap, sessionsSnap, exSnap] = await Promise.all([
      getDocs(collection(db, "workers")),
      getDocs(collection(db, "tasks")),
      isOpsOnly ? Promise.resolve(null) : getDoc(doc(db, "settings", "hr")).catch(() => null),
      isOpsOnly ? Promise.resolve(null) : getDocs(collection(db, "workSessions")),
      isOpsOnly ? Promise.resolve(null) : getDocs(collection(db, "exceptionRequests")).catch(() => null),
    ]);

    const settings: HrSettings = {
      ...DEFAULT_HR_SETTINGS,
      ...((hrSnap?.data() ?? {}) as Partial<HrSettings>),
    };
    const { start, end, label: periodLabel } = resolvePeriodDates(
      draft.period ?? "cycle",
      settings,
      draft.startDate,
      draft.endDate,
      draft.lastDays,
      draft.title,
    );
    const startYmd = cairoYmd(start);
    const endYmd = cairoYmd(end);

    const allWorkers: Array<{ id: string; name: string; department: string; role: string }> = [];
    workersSnap.forEach((d) => {
      const data = d.data();
      if (data.status && data.status !== "approved") return;
      allWorkers.push({
        id: d.id,
        name: getWorkerDisplayName({
          id: d.id,
          firstName: str(data.firstName),
          lastName: str(data.lastName),
          email: str(data.email),
        }),
        department: str(data.department, "general"),
        role: str(data.role, "member"),
      });
    });
    const probeTitle = (draft.title || "").toLowerCase();
    const targetWorker =
      (draft.filterWorkerId && allWorkers.find((w) => w.id === draft.filterWorkerId)) ||
      allWorkers.find((w) => probeTitle.includes(w.name.toLowerCase())) ||
      allWorkers[0];
    if (!targetWorker) {
      throw new Error("No approved team member found for scorecard.");
    }

    const headers = isOpsOnly
      ? ["Category", "Metric / Task", "Status", "Details"]
      : ["Category", "Metric / Record", "Status", "Value / Details"];
    const rows: (string | number)[][] = [];

    const scorecardTaskWindow: ResolvedReportDateWindow | null =
      draft.period === "all" && !draft.startDate && !draft.endDate && !draft.lastDays
        ? null
        : { fromDate: startYmd, toDate: endYmd, label: periodLabel };
    let completedTasks = 0;
    let openTasks = 0;
    let overdueTasks = 0;
    if (role !== "hr_admin") {
      const workerTasks: Array<{
        title: string;
        status: string;
        projectName: string;
        dueYmd: string;
        completedYmd: string | null;
        activityDates: string[];
        activityYmd: string;
      }> = [];
      tasksSnap.forEach((d) => {
        const data = d.data() as Record<string, unknown>;
        const assignees = Array.isArray(data.assignedTo)
          ? data.assignedTo.map(String)
          : typeof data.assignedTo === "string"
            ? [data.assignedTo]
            : [];
        if (!assignees.includes(targetWorker.id)) return;
        const st = str(data.status, "assigned");
        const dueY = parseYmdSafe(data.dueDate) ?? "—";
        const act = extractTaskActivitySummary(data, st, dueY);
        workerTasks.push({
          title: str(data.title, "Untitled"),
          status: st,
          projectName: str(data.projectName, "General"),
          dueYmd: dueY,
          completedYmd: act.completedYmd,
          activityDates: act.activityDates,
          activityYmd: act.activityYmd,
        });
      });
      for (const wt of filterTasksByDateWindow(workerTasks, scorecardTaskWindow)) {
        if (wt.status === "completed") completedTasks += 1;
        else {
          openTasks += 1;
          if (wt.dueYmd !== "—" && wt.dueYmd < todayYmd) overdueTasks += 1;
        }
        rows.push([
          "Task",
          wt.title,
          formatStatusLabel(wt.status),
          `Project: ${wt.projectName} · Due: ${wt.dueYmd}`,
        ]);
      }
    }

    let workedDays = 0;
    let totalHours = 0;
    let onTimeCount = 0;
    let lateCount = 0;
    let approvedOtHours = 0;
    if (!isOpsOnly && sessionsSnap) {
      const targetSessions: SessionForHr[] = [];
      sessionsSnap.forEach((d) => {
        const data = d.data();
        if (isVerifiedAdminStaffSession(data) || str(data.workerId) !== targetWorker.id) return;
        targetSessions.push({ id: d.id, ...(data as Record<string, unknown>) } as SessionForHr);
      });
      const inRange = workerSessionsInRange(targetSessions, targetWorker.id, start, end);
      const daySet = new Set<string>();
      for (const s of inRange) {
        const dk = sessionDateYmd(s);
        if (dk) daySet.add(dk);
        const pol = calculateAttendancePolicy(s, settings);
        totalHours += pol.totalHours;
        if (pol.attendanceStatus === "on-time") onTimeCount += 1;
        else if (pol.isLate) lateCount += 1;
        rows.push([
          "Shift",
          dk || "Shift",
          pol.attendanceStatus,
          `${round1(pol.totalHours)}h logged`,
        ]);
      }
      workedDays = daySet.size;
      exSnap?.forEach((d) => {
        const data = d.data();
        if (str(data.workerId) !== targetWorker.id) return;
        const dt = str(data.exceptionDate || data.date).slice(0, 10);
        if (dt && (dt < startYmd || dt > endYmd)) return;
        if (str(data.type) === "overtime" && str(data.status) === "approved") {
          approvedOtHours += num(data.lateMinutes ?? data.overtimeMinutes, 0) / 60;
        }
        rows.push([
          "HR Request",
          str(data.type, "exception"),
          str(data.status, "pending"),
          dt || "—",
        ]);
      });
    }

    const title = draft.title || `Scorecard · ${targetWorker.name}`;
    const kpis: AiReportKpi[] = isOpsOnly
      ? [
          { label: "Team Member", value: targetWorker.name, tone: "sky" },
          { label: "Completed Tasks", value: String(completedTasks), tone: "emerald" },
          { label: "Open Tasks", value: String(openTasks) },
          { label: "Overdue", value: String(overdueTasks), tone: overdueTasks > 0 ? "red" : "emerald" },
        ]
      : [
          { label: "Team Member", value: targetWorker.name, tone: "sky" },
          { label: "Days / Hours", value: `${workedDays}d · ${round1(totalHours)}h`, tone: "emerald" },
          { label: "On-Time / Late", value: `${onTimeCount} / ${lateCount}`, tone: lateCount > 0 ? "amber" : "emerald" },
          ...(role === "super_admin"
            ? [{ label: "Tasks Done", value: `${completedTasks}/${completedTasks + openTasks}`, tone: "sky" as const }]
            : [{ label: "Approved OT", value: `${round1(approvedOtHours)}h`, tone: "sky" as const }]),
        ];

    const charts: AiReportChartSpec[] = isOpsOnly
      ? [
          {
            id: "worker_tasks_donut",
            kind: "donut",
            title: "Task Delivery Split",
            centerValue: String(completedTasks + openTasks),
            centerLabel: "Tasks",
            segments: [
              { label: "Completed", value: completedTasks, color: "#10b981" },
              { label: "Open (On Track)", value: Math.max(0, openTasks - overdueTasks), color: "#0ea5e9" },
              { label: "Overdue", value: overdueTasks, color: "#ef4444" },
            ],
          },
        ]
      : [
          {
            id: "worker_punctuality_donut",
            kind: "donut",
            title: "Shift Punctuality",
            centerValue: `${workedDays}d`,
            centerLabel: "Worked",
            segments: [
              { label: "On-Time", value: onTimeCount, color: "#10b981" },
              { label: "Late", value: lateCount, color: "#f59e0b" },
            ],
          },
        ];

    return {
      reportType,
      title,
      subtitle: `${targetWorker.department} · ${targetWorker.role}`,
      periodLabel,
      generatedAt,
      kpis,
      charts,
      headers,
      rows,
      csvFilename: `mft-scorecard-${targetWorker.name.replace(/\s+/g, "-").toLowerCase()}-${todayYmd}.csv`,
      markdownSummary: buildMarkdownSummary(title, periodLabel, kpis, headers, rows),
    };
  }

  /* ──────────────── C. CLIENT LEADS & PORTALS REPORT (SUPER ADMIN ONLY) ──────────────── */
  if (reportType === "client_leads_portals") {
    const [subsSnap, portalsSnap] = await Promise.all([
      getDocs(collection(db, "submissions")),
      getDoc(doc(db, "settings", "client_portals_v1")).catch(() => null),
    ]);

    const portalsMap: Record<string, ClientRolloutPortal> = {
      [ARC_DEFAULT_PORTAL.id]: ARC_DEFAULT_PORTAL,
      ...((portalsSnap?.data()?.portals ?? {}) as Record<string, ClientRolloutPortal>),
    };
    const portals = Object.values(portalsMap);

    const reportWindow = resolveReportDateWindow(draft, todayYmd);
    const leadCounts = { new: 0, contacted: 0, "in-progress": 0, completed: 0 };
    const headers = ["Source", "Name / Client", "Status", "Service / Scope", "Date"];
    const rows: (string | number)[][] = [];
    let matchedLeadsCount = 0;

    subsSnap.forEach((d) => {
      const data = d.data();
      const dt = parseYmdSafe(data.submittedAt ?? data.timestamp ?? data.createdAt) ?? "—";
      if (reportWindow && (dt === "—" || dt < reportWindow.fromDate || dt > reportWindow.toDate)) {
        return;
      }
      matchedLeadsCount += 1;
      const st = str(data.status, "new").toLowerCase();
      if (st in leadCounts) leadCounts[st as keyof typeof leadCounts] += 1;
      const svcs = Array.isArray(data.services) ? data.services.join(", ") : "—";
      rows.push(["Lead", str(data.company) || str(data.fullName, "Lead"), st, svcs || "—", dt]);
    });

    let portalApproved = 0;
    let portalReady = 0;
    let portalRevisions = 0;
    const portalBreakdowns: AiReportBreakdownItem[] = [];
    for (const p of portals) {
      const feed = Array.isArray(p.feedCalendar) ? p.feedCalendar : [];
      const app = feed.filter((f) => f.publishStatus === "Approved" || f.publishStatus === "Published" || f.publishStatus === "Scheduled").length;
      const rdy = feed.filter((f) => f.publishStatus === "Ready for Review").length;
      const rev = feed.filter((f) => f.publishStatus === "Revision Requested").length;
      portalApproved += app;
      portalReady += rdy;
      portalRevisions += rev;
      rows.push([
        "Client Portal",
        p.clientName || p.clientCode,
        rev > 0 ? "Revision Requested" : rdy > 0 ? "Ready for Review" : "Approved",
        p.projectTitle || p.id,
        p.updatedAtIso ? p.updatedAtIso.slice(0, 10) : "—",
      ]);
      portalBreakdowns.push({
        label: p.clientName || p.clientCode,
        sublabel: p.accountManagerName || "Portal",
        value: feed.length,
        maxValue: Math.max(1, feed.length),
        displayValue: `${feed.length} posts`,
        tone: rev > 0 ? "red" : rdy > 0 ? "amber" : "emerald",
        badges: [`${app} approved`, `${rdy} review`, `${rev} revisions`],
      });
    }

    const totalLeads = matchedLeadsCount;
    const title = draft.title || "Client Leads & Rollout Portals Report";
    const periodLabel = formatReportPeriodLabel(reportWindow, `Live Snapshot (${todayYmd})`);
    const kpis: AiReportKpi[] = [
      { label: "Total Leads", value: String(totalLeads), tone: "sky" },
      { label: "New Leads", value: String(leadCounts.new), tone: leadCounts.new > 0 ? "amber" : "emerald" },
      { label: "Active Portals", value: String(portals.length), tone: "sky" },
      { label: "Approved Posts", value: String(portalApproved), tone: "emerald" },
      { label: "Revisions Requested", value: String(portalRevisions), tone: portalRevisions > 0 ? "red" : "emerald" },
    ];
    const charts: AiReportChartSpec[] = [
      {
        id: "leads_status_donut",
        kind: "donut",
        title: "Inbound Leads Funnel",
        centerValue: String(totalLeads),
        centerLabel: "Leads",
        segments: [
          { label: "New", value: leadCounts.new, color: "#10b981" },
          { label: "Contacted", value: leadCounts.contacted, color: "#0ea5e9" },
          { label: "In Progress", value: leadCounts["in-progress"], color: "#f59e0b" },
          { label: "Completed", value: leadCounts.completed, color: "#64748b" },
        ],
      },
      {
        id: "portals_deliverables_donut",
        kind: "donut",
        title: "Client Portal Deliverables",
        centerValue: String(portalApproved + portalReady + portalRevisions),
        centerLabel: "Posts",
        segments: [
          { label: "Approved / Live", value: portalApproved, color: "#10b981" },
          { label: "Ready for Review", value: portalReady, color: "#f59e0b" },
          { label: "Revision Requested", value: portalRevisions, color: "#ef4444" },
        ],
      },
    ];

    return {
      reportType,
      title,
      subtitle: "Inbound Submissions Funnel & Client Rollout Portals",
      periodLabel,
      generatedAt,
      kpis,
      charts,
      breakdownTitle: "Client Portal Progress",
      breakdowns: portalBreakdowns,
      headers,
      rows,
      csvFilename: `mft-leads-portals-${todayYmd}.csv`,
      markdownSummary: buildMarkdownSummary(title, periodLabel, kpis, headers, rows),
    };
  }

  /* ──────────────── 1. ATTENDANCE REPORT (HR / SUPER) ──────────────── */
  if (reportType === "attendance") {
    const [hrSnap, workersSnap, sessionsSnap, exSnap, holSnap] = await Promise.all([
      getDoc(doc(db, "settings", "hr")).catch(() => null),
      getDocs(collection(db, "workers")),
      getDocs(collection(db, "workSessions")),
      getDocs(collection(db, "exceptionRequests")).catch(() => null),
      getDocs(collection(db, "holidays")).catch(() => null),
    ]);

    const settings: HrSettings = {
      ...DEFAULT_HR_SETTINGS,
      ...((hrSnap?.data() ?? {}) as Partial<HrSettings>),
    };
    const { start, end, label: periodLabel } = resolvePeriodDates(
      draft.period,
      settings,
      draft.startDate,
      draft.endDate,
      draft.lastDays,
      draft.title,
    );

    const holidays: HolidayItem[] = [];
    holSnap?.forEach((d) => {
      const data = d.data();
      if (typeof data.date === "string") {
        holidays.push({
          id: d.id,
          name: str(data.name, "Holiday"),
          date: data.date,
          endDate: typeof data.endDate === "string" ? data.endDate : undefined,
          type:
            data.type === "religious" || data.type === "company" || data.type === "special"
              ? data.type
              : "national",
          isPaid: data.isPaid !== false,
        });
      }
    });

    const approvedOtByWorker = new Map<string, ApprovedOvertimeItem[]>();
    exSnap?.forEach((d) => {
      const data = d.data();
      if (str(data.type) !== "overtime" || str(data.status) !== "approved") return;
      const wId = str(data.workerId);
      const dt = str(data.exceptionDate || data.date).slice(0, 10);
      const mins = num(data.lateMinutes ?? data.overtimeMinutes, 0);
      if (!wId || !dt || mins <= 0) return;
      const list = approvedOtByWorker.get(wId) ?? [];
      list.push({ date: dt, minutes: mins });
      approvedOtByWorker.set(wId, list);
    });

    const allSessions: SessionForHr[] = [];
    sessionsSnap.forEach((d) => {
      const data = d.data();
      if (isVerifiedAdminStaffSession(data)) return;
      allSessions.push({ id: d.id, ...(data as Record<string, unknown>) } as SessionForHr);
    });

    const workers: Array<{ id: string; name: string; department: string }> = [];
    workersSnap.forEach((d) => {
      const data = d.data();
      if (data.status && data.status !== "approved") return;
      if (draft.filterWorkerId && d.id !== draft.filterWorkerId) return;
      workers.push({
        id: d.id,
        name: getWorkerDisplayName({
          id: d.id,
          firstName: str(data.firstName),
          lastName: str(data.lastName),
          email: str(data.email),
        }),
        department: str(data.department, "general"),
      });
    });
    workers.sort((a, b) => a.name.localeCompare(b.name));

    const headers = ["Worker", "Department", "Days Worked", "Total Hours", "On-Time", "Late", "Approved OT (h)"];
    const rows: (string | number)[][] = [];
    const attendanceStats: Array<{
      name: string;
      department: string;
      workedDays: number;
      hours: number;
      onTimeCount: number;
      lateCount: number;
      otHrs: number;
    }> = [];
    let totalShifts = 0;
    let totalHours = 0;
    let totalLate = 0;
    let totalOtHours = 0;

    for (const w of workers) {
      const ws = workerSessionsInRange(allSessions, w.id, start, end);
      const otItems = approvedOtByWorker.get(w.id) ?? [];
      const startYmd = cairoYmd(start);
      const endYmd = cairoYmd(end);
      const otMins = otItems
        .filter((o) => o.date >= startYmd && o.date <= endYmd)
        .reduce((acc, o) => acc + o.minutes, 0);

      const workedDateSet = new Set<string>();
      let workerHours = 0;
      let onTimeCount = 0;
      let lateCount = 0;
      for (const s of ws) {
        const dKey = sessionDateYmd(s);
        if (dKey) workedDateSet.add(dKey);
        const pol = calculateAttendancePolicy(s, settings);
        workerHours += pol.totalHours;
        if (pol.attendanceStatus === "on-time") onTimeCount += 1;
        else if (pol.isLate) lateCount += 1;
      }

      const workedDays = workedDateSet.size;
      const hours = round1(workerHours);
      const otHrs = round1(otMins / 60);
      totalShifts += workedDays;
      totalHours += hours;
      totalLate += lateCount;
      totalOtHours += otHrs;

      attendanceStats.push({
        name: w.name,
        department: w.department,
        workedDays,
        hours,
        onTimeCount,
        lateCount,
        otHrs,
      });

      rows.push([
        w.name,
        w.department,
        workedDays,
        hours,
        onTimeCount,
        lateCount,
        otHrs,
      ]);
    }
    void holidays;

    const maxAttHours = Math.max(1, ...attendanceStats.map((x) => x.hours));
    const breakdowns: AiReportBreakdownItem[] = [...attendanceStats]
      .sort((a, b) => b.hours - a.hours || b.workedDays - a.workedDays)
      .map((x) => ({
        label: x.name,
        sublabel: x.department,
        value: x.hours,
        maxValue: maxAttHours,
        displayValue: `${x.hours}h · ${x.workedDays}d`,
        tone: x.workedDays === 0 ? "default" : x.lateCount > 0 ? "amber" : "emerald",
        badges: [
          `${x.onTimeCount} on-time`,
          ...(x.lateCount > 0 ? [`${x.lateCount} late`] : []),
          ...(x.otHrs > 0 ? [`${x.otHrs}h OT`] : []),
        ],
      }));

    const title = draft.title || "Attendance & Work Sessions Report";
    const kpis: AiReportKpi[] = [
      { label: "Approved Staff", value: String(workers.length) },
      { label: "Workdays Logged", value: String(totalShifts), tone: "sky" },
      { label: "Total Hours", value: `${round1(totalHours)}h`, tone: "emerald" },
      { label: "Late Arrivals", value: String(totalLate), tone: totalLate > 0 ? "amber" : "emerald" },
      { label: "Approved OT", value: `${round1(totalOtHours)}h`, tone: "sky" },
    ];

    const charts: AiReportChartSpec[] = [
      {
        id: "att_punctuality",
        kind: "donut",
        title: "Attendance Punctuality",
        centerValue: String(totalShifts),
        centerLabel: "Shifts",
        segments: [
          { label: "On-Time", value: Math.max(0, totalShifts - totalLate), color: "#10b981" },
          { label: "Late", value: totalLate, color: "#f59e0b" },
        ],
      },
      {
        id: "att_hours_bar",
        kind: "bar",
        title: "Hours Logged by Staff",
        segments: [...attendanceStats]
          .sort((a, b) => b.hours - a.hours)
          .slice(0, 8)
          .map((x) => ({
            label: x.name.split(" ")[0] || x.name,
            value: x.hours,
            displayValue: `${x.hours}h`,
            color: x.lateCount > 0 ? "#f59e0b" : "#10b981",
          })),
      },
    ];

    return {
      reportType,
      title,
      subtitle: "Live HR-POL-2026 Attendance Summary",
      periodLabel,
      generatedAt,
      kpis,
      charts,
      breakdownTitle: "Attendance & Hours by Staff",
      breakdowns,
      headers,
      rows,
      csvFilename: `mft-attendance-${todayYmd}.csv`,
      markdownSummary: buildMarkdownSummary(title, periodLabel, kpis, headers, rows),
    };
  }

  /* ──────────────── 2. PAYROLL REPORT (HR-POL-2026, HR / SUPER) ──────────────── */
  if (reportType === "payroll") {
    const [hrSnap, workersSnap, sessionsSnap, exSnap, holSnap, ledgerSnap, adjSnap, reimbSnap] =
      await Promise.all([
        getDoc(doc(db, "settings", "hr")).catch(() => null),
        getDocs(collection(db, "workers")),
        getDocs(collection(db, "workSessions")),
        getDocs(collection(db, "exceptionRequests")).catch(() => null),
        getDocs(collection(db, "holidays")).catch(() => null),
        getDocs(collection(db, "permissionLedger")).catch(() => null),
        getDocs(collection(db, "payrollAdjustments")).catch(() => null),
        getDocs(collection(db, "reimbursements")).catch(() => null),
      ]);

    const settings: HrSettings = {
      ...DEFAULT_HR_SETTINGS,
      ...((hrSnap?.data() ?? {}) as Partial<HrSettings>),
    };
    const { start, end, label: periodLabel } = resolvePeriodDates(
      draft.period,
      settings,
      draft.startDate,
      draft.endDate,
      draft.lastDays,
      draft.title,
    );
    const startYmd = cairoYmd(start);
    const endYmd = cairoYmd(end);

    const holidays: HolidayItem[] = [];
    holSnap?.forEach((d) => {
      const data = d.data();
      if (typeof data.date === "string") {
        holidays.push({
          id: d.id,
          name: str(data.name, "Holiday"),
          date: data.date,
          endDate: typeof data.endDate === "string" ? data.endDate : undefined,
          type:
            data.type === "religious" || data.type === "company" || data.type === "special"
              ? data.type
              : "national",
          isPaid: data.isPaid !== false,
        });
      }
    });

    const allSessions: SessionForHr[] = [];
    sessionsSnap.forEach((d) => {
      const data = d.data();
      if (isVerifiedAdminStaffSession(data)) return;
      allSessions.push({ id: d.id, ...(data as Record<string, unknown>) } as SessionForHr);
    });

    const approvedOtByWorker = new Map<string, ApprovedOvertimeItem[]>();
    const leaveDaysByWorker = new Map<string, { paid: number; unpaid: number }>();
    exSnap?.forEach((d) => {
      const data = d.data();
      if (str(data.status) !== "approved") return;
      const wId = str(data.workerId);
      const dt = str(data.exceptionDate || data.date).slice(0, 10);
      if (!wId || !dt || dt < startYmd || dt > endYmd) return;
      const t = str(data.type);
      if (t === "overtime") {
        const mins = num(data.lateMinutes ?? data.overtimeMinutes, 0);
        if (mins > 0) {
          const list = approvedOtByWorker.get(wId) ?? [];
          list.push({ date: dt, minutes: mins });
          approvedOtByWorker.set(wId, list);
        }
      } else if (t === "annual_leave" || t === "sick_leave" || t === "emergency_leave") {
        const cur = leaveDaysByWorker.get(wId) ?? { paid: 0, unpaid: 0 };
        cur.paid += num(data.leaveDays, 1);
        leaveDaysByWorker.set(wId, cur);
      } else if (t === "unpaid_leave") {
        const cur = leaveDaysByWorker.get(wId) ?? { paid: 0, unpaid: 0 };
        cur.unpaid += num(data.leaveDays, 1);
        leaveDaysByWorker.set(wId, cur);
      }
    });

    const ledgerByWorker = new Map<string, PermissionLedgerEntry[]>();
    ledgerSnap?.forEach((d) => {
      const data = d.data();
      const wId = str(data.workerId);
      if (!wId) return;
      const list = ledgerByWorker.get(wId) ?? [];
      list.push({ id: d.id, ...(data as Record<string, unknown>) } as PermissionLedgerEntry);
      ledgerByWorker.set(wId, list);
    });

    const adjByWorker = new Map<string, PayrollAdjustment[]>();
    adjSnap?.forEach((d) => {
      const data = d.data();
      const wId = str(data.workerId);
      if (!wId) return;
      const list = adjByWorker.get(wId) ?? [];
      list.push({ id: d.id, ...(data as Record<string, unknown>) } as PayrollAdjustment);
      adjByWorker.set(wId, list);
    });

    let approvedReimbTotal = 0;
    reimbSnap?.forEach((d) => {
      const data = d.data();
      if (str(data.stage) === "approved" || str(data.stage) === "paid") {
        const dt = str(data.date || data.createdAt, "").slice(0, 10);
        if (dt && dt >= startYmd && dt <= endYmd) {
          approvedReimbTotal += num(data.approvedAmount ?? data.invoiceAmount ?? data.amount, 0);
        }
      }
    });

    const workers: Array<{
      id: string;
      name: string;
      department: string;
      hourlyRate: number;
      startDate: string | null;
    }> = [];
    workersSnap.forEach((d) => {
      const data = d.data();
      if (data.status && data.status !== "approved") return;
      if (draft.filterWorkerId && d.id !== draft.filterWorkerId) return;
      const expectedSalary = num(data.expectedSalary, 0);
      const explicitHourly = num(data.hourlyRate, 0);
      const hourlyRate =
        explicitHourly > 0
          ? explicitHourly
          : expectedSalary > 0
            ? expectedSalary / (22 * (settings.standardHours || 8))
            : settings.defaultHourlyRate;
      const rawStart = str(data.attendanceStartDate || data.hireDate) || null;
      workers.push({
        id: d.id,
        name: getWorkerDisplayName({
          id: d.id,
          firstName: str(data.firstName),
          lastName: str(data.lastName),
          email: str(data.email),
        }),
        department: str(data.department, "general"),
        hourlyRate,
        startDate: rawStart,
      });
    });
    workers.sort((a, b) => a.name.localeCompare(b.name));

    const headers = [
      "Worker",
      "Department",
      "Worked Days",
      "Hours",
      "OT Pay (EGP)",
      "Deductions (EGP)",
      "Net Pay (EGP)",
    ];
    const rows: (string | number)[][] = [];
    let grandNet = 0;
    let grandOtPay = 0;
    let grandDeductions = 0;

    for (const w of workers) {
      const ws = workerSessionsInRange(allSessions, w.id, start, end);
      const leaves = leaveDaysByWorker.get(w.id) ?? { paid: 0, unpaid: 0 };
      const pay = computePayrollForWorker(ws, w.hourlyRate, start, end, {
        weekendDays: settings.weekendDays,
        holidays,
        settings,
        adjustments: adjByWorker.get(w.id) ?? [],
        permissionLedger: ledgerByWorker.get(w.id) ?? [],
        approvedOvertime: approvedOtByWorker.get(w.id) ?? [],
        workerStartDate: w.startDate,
        approvedLeaveDays: leaves.paid + leaves.unpaid,
        paidLeaveDays: leaves.paid,
        unpaidLeaveDays: leaves.unpaid,
        capAtToday: true,
      });
      const totalDed = Math.round(
        pay.absencePenalty + pay.totalLatePenaltyEgp + pay.manualDeductions + pay.salaryAdvances,
      );
      const otPay = Math.round(pay.overtimePay);
      const netPay = Math.round(pay.netPayable);
      grandNet += netPay;
      grandOtPay += otPay;
      grandDeductions += totalDed;

      rows.push([
        w.name,
        w.department,
        pay.daysWorked,
        round1(pay.totalHours),
        otPay,
        totalDed,
        netPay,
      ]);
    }

    const title = draft.title || "Payroll Summary Report (HR-POL-2026)";
    const maxNetPay = Math.max(1, ...rows.map((r) => Number(r[6] || 0)));
    const breakdowns: AiReportBreakdownItem[] = [...rows]
      .sort((a, b) => Number(b[6] || 0) - Number(a[6] || 0))
      .map((r) => ({
        label: String(r[0]),
        sublabel: String(r[1]),
        value: Math.max(0, Number(r[6] || 0)),
        maxValue: maxNetPay,
        displayValue: formatMoney(Number(r[6] || 0)),
        tone: Number(r[5] || 0) > 0 ? "amber" : "emerald",
        badges: [
          `${r[2]}d · ${r[3]}h`,
          ...(Number(r[4] || 0) > 0 ? [`+${formatMoney(Number(r[4]))} OT`] : []),
          ...(Number(r[5] || 0) > 0 ? [`-${formatMoney(Number(r[5]))} ded`] : []),
        ],
      }));

    const kpis: AiReportKpi[] = [
      { label: "Staff Evaluated", value: String(workers.length) },
      { label: "Total Net Payroll", value: formatMoney(grandNet), tone: "emerald" },
      { label: "Approved OT Pay", value: formatMoney(grandOtPay), tone: "sky" },
      { label: "Total Deductions", value: formatMoney(grandDeductions), tone: grandDeductions > 0 ? "amber" : "default" },
      { label: "Approved Reimbursements", value: formatMoney(approvedReimbTotal) },
    ];

    const charts: AiReportChartSpec[] = [
      {
        id: "payroll_net_bar",
        kind: "bar",
        title: "Net Payroll Distribution (EGP)",
        segments: [...rows]
          .sort((a, b) => Number(b[6] || 0) - Number(a[6] || 0))
          .slice(0, 8)
          .map((r) => ({
            label: String(r[0]).split(" ")[0] || String(r[0]),
            value: Math.max(0, Number(r[6] || 0)),
            displayValue: formatMoney(Number(r[6] || 0)),
            color: Number(r[5] || 0) > 0 ? "#f59e0b" : "#10b981",
          })),
      },
    ];

    return {
      reportType,
      title,
      subtitle: settings.policy2026Enabled !== false ? "HR-POL-2026 Active Calculation" : "Legacy Payroll Calculation",
      periodLabel,
      generatedAt,
      kpis,
      charts,
      breakdownTitle: "Net Payroll by Staff",
      breakdowns,
      headers,
      rows,
      csvFilename: `mft-payroll-${todayYmd}.csv`,
      markdownSummary: buildMarkdownSummary(title, periodLabel, kpis, headers, rows),
    };
  }

  /* ──────────────── 3. EXCEPTIONS & REIMBURSEMENTS REPORT (HR / SUPER) ──────────────── */
  if (reportType === "exceptions_reimbursements") {
    const [exSnap, reimbSnap, workersSnap] = await Promise.all([
      getDocs(collection(db, "exceptionRequests")),
      getDocs(collection(db, "reimbursements")),
      getDocs(collection(db, "workers")),
    ]);

    const nameById = new Map<string, string>();
    workersSnap.forEach((d) => {
      const data = d.data();
      nameById.set(
        d.id,
        getWorkerDisplayName({
          id: d.id,
          firstName: str(data.firstName),
          lastName: str(data.lastName),
          email: str(data.email),
        }),
      );
    });

    const reportWindow = resolveReportDateWindow(draft, todayYmd);
    const headers = ["Category", "Worker", "Type", "Date", "Status / Stage", "Minutes / Amount", "Reason"];
    const rows: (string | number)[][] = [];
    let pendingEx = 0;
    let approvedEx = 0;
    let pendingReimb = 0;
    let reimbEgp = 0;

    exSnap.forEach((d) => {
      const data = d.data();
      const dateYmd = str(data.exceptionDate || data.date, "—").slice(0, 10);
      if (reportWindow && /^\d{4}-\d{2}-\d{2}$/.test(dateYmd)) {
        if (dateYmd < reportWindow.fromDate || dateYmd > reportWindow.toDate) return;
      } else if (reportWindow && !/^\d{4}-\d{2}-\d{2}$/.test(dateYmd)) {
        return;
      }
      const status = str(data.status, "pending");
      if (status === "pending") pendingEx += 1;
      if (status === "approved") approvedEx += 1;
      const mins = num(data.lateMinutes ?? data.overtimeMinutes, 0);
      rows.push([
        "Exception",
        str(data.workerName) || nameById.get(str(data.workerId)) || "Worker",
        str(data.type, "exception"),
        dateYmd,
        status,
        mins > 0 ? `${mins}m` : "—",
        str(data.reason, "—").slice(0, 80),
      ]);
    });

    reimbSnap.forEach((d) => {
      const data = d.data();
      const dateYmd = str(data.date, "—").slice(0, 10);
      if (reportWindow && /^\d{4}-\d{2}-\d{2}$/.test(dateYmd)) {
        if (dateYmd < reportWindow.fromDate || dateYmd > reportWindow.toDate) return;
      } else if (reportWindow && !/^\d{4}-\d{2}-\d{2}$/.test(dateYmd)) {
        return;
      }
      const stage = str(data.stage, "review");
      const amount = num(data.amount, 0);
      if (stage === "pre_approval" || stage === "review") pendingReimb += 1;
      reimbEgp += amount;
      rows.push([
        "Reimbursement",
        str(data.workerName) || nameById.get(str(data.workerId)) || "Worker",
        str(data.type, "outdoor"),
        dateYmd,
        stage,
        `${Math.round(amount)} EGP`,
        str(data.notes || data.description, "—").slice(0, 80),
      ]);
    });

    const title = draft.title || "Exceptions & Reimbursements Report";
    const exPeriodLabel = formatReportPeriodLabel(reportWindow, `As of ${todayYmd}`);
    const reqByWorker = new Map<string, { count: number; exceptions: number; claims: number; egp: number }>();
    for (const r of rows) {
      const workerName = String(r[1] || "Worker");
      const cur = reqByWorker.get(workerName) ?? { count: 0, exceptions: 0, claims: 0, egp: 0 };
      cur.count += 1;
      if (r[0] === "Exception") cur.exceptions += 1;
      else {
        cur.claims += 1;
        cur.egp += Number(String(r[5] || "0").replace(/[^0-9.]/g, "")) || 0;
      }
      reqByWorker.set(workerName, cur);
    }
    const maxReqCount = Math.max(1, ...Array.from(reqByWorker.values()).map((v) => v.count));
    const breakdowns: AiReportBreakdownItem[] = Array.from(reqByWorker.entries())
      .sort((a, b) => b[1].count - a[1].count)
      .map(([name, st]) => ({
        label: name,
        value: st.count,
        maxValue: maxReqCount,
        displayValue: `${st.count} request${st.count === 1 ? "" : "s"}`,
        tone: st.claims > 0 ? "sky" : "amber",
        badges: [
          ...(st.exceptions > 0 ? [`${st.exceptions} exception${st.exceptions === 1 ? "" : "s"}`] : []),
          ...(st.claims > 0 ? [`${st.claims} claim${st.claims === 1 ? "" : "s"} (${formatMoney(st.egp)})`] : []),
        ],
      }));

    const kpis: AiReportKpi[] = [
      { label: "Pending Exceptions", value: String(pendingEx), tone: pendingEx > 0 ? "amber" : "emerald" },
      { label: "Approved Exceptions", value: String(approvedEx), tone: "emerald" },
      { label: "Pending Claims", value: String(pendingReimb), tone: pendingReimb > 0 ? "amber" : "emerald" },
      { label: "Total Claims Value", value: formatMoney(reimbEgp), tone: "sky" },
    ];

    const rejectedCount = rows.filter((r) => String(r[4]).toLowerCase() === "rejected").length;
    const charts: AiReportChartSpec[] = [
      {
        id: "ex_status_donut",
        kind: "donut",
        title: "Requests & Claims Status",
        centerValue: String(rows.length),
        centerLabel: "Total",
        segments: [
          { label: "Approved", value: approvedEx, color: "#10b981" },
          { label: "Pending", value: pendingEx + pendingReimb, color: "#f59e0b" },
          { label: "Rejected", value: rejectedCount, color: "#ef4444" },
        ],
      },
    ];

    return {
      reportType,
      title,
      subtitle: "All Studio Exceptions, Overtime, Leave & Expense Claims",
      periodLabel: exPeriodLabel,
      generatedAt,
      kpis,
      charts,
      breakdownTitle: "Requests & Claims by Staff",
      breakdowns,
      headers,
      rows,
      csvFilename: `mft-exceptions-reimbursements-${todayYmd}.csv`,
      markdownSummary: buildMarkdownSummary(title, exPeriodLabel, kpis, headers, rows),
    };
  }

  /* ──────────────── 4 & 5. OPS REPORTS (PROJECTS & TASKS / AM WORKLOAD) ──────────────── */
  const isOpsOnly = role === "ops_admin";
  const [projectsSnap, tasksSnap, accountsSnap, workersSnap] = await Promise.all([
    getDocs(collection(db, "projects")),
    getDocs(collection(db, "tasks")),
    isOpsOnly && cleanEmail
      ? getDocs(
          query(
            collection(db, WORKSPACE_ACCOUNTS_COLLECTION),
            where("ownerEmail", "==", cleanEmail),
          ),
        )
      : getDocs(collection(db, WORKSPACE_ACCOUNTS_COLLECTION)),
    getDocs(collection(db, "workers")),
  ]);

  const workerNameById = new Map<string, string>();
  workersSnap.forEach((d) => {
    const data = d.data();
    workerNameById.set(
      d.id,
      getWorkerDisplayName({
        id: d.id,
        firstName: str(data.firstName),
        lastName: str(data.lastName),
        email: str(data.email),
      }),
    );
  });

  const accounts: WorkspaceAccount[] = [];
  const ownedAccountIds = new Set<string>();
  accountsSnap.forEach((d) => {
    const data = d.data();
    const ownerEmail = str(data.ownerEmail).toLowerCase();
    if (isOpsOnly && ownerEmail !== cleanEmail) return;
    ownedAccountIds.add(d.id);
    accounts.push({
      id: d.id,
      name: str(data.name, "Account"),
      code: str(data.code),
      industry: str(data.industry),
      status: (str(data.status, "active") as WorkspaceAccount["status"]) || "active",
      priority: (str(data.priority, "normal") as WorkspaceAccount["priority"]) || "normal",
      services: Array.isArray(data.services) ? data.services.map(String) : [],
      contactName: str(data.contactName),
      contactPhone: str(data.contactPhone),
      contactEmail: str(data.contactEmail),
      notes: str(data.notes),
      ownerEmail,
      ownerName: str(data.ownerName || ownerEmail, "Account Manager"),
      createdByEmail: str(data.createdByEmail || ownerEmail).toLowerCase(),
      createdByName: str(data.createdByName || data.ownerName, "Account Manager"),
      linkedProjectIds: Array.isArray(data.linkedProjectIds) ? data.linkedProjectIds.map(String) : [],
    });
  });

  const allProjects: WorkspaceProjectLike[] = [];
  projectsSnap.forEach((d) => {
    const data = d.data();
    allProjects.push({
      id: d.id,
      name: str(data.name, "Untitled"),
      clientName: str(data.clientName || data.client) || null,
      status: str(data.status, "active"),
      accountId: str(data.accountId) || null,
      accountIds: Array.isArray(data.accountIds) ? data.accountIds.map(String) : null,
      accountManagerEmail: str(data.accountManagerEmail).toLowerCase() || null,
      accountManagerEmails: Array.isArray(data.accountManagerEmails)
        ? data.accountManagerEmails.map((x) => String(x).toLowerCase())
        : null,
      accountManagerName: str(data.accountManagerName) || null,
      accountManagerNames: Array.isArray(data.accountManagerNames)
        ? data.accountManagerNames.map(String)
        : null,
    });
  });

  const scopedProjects = isOpsOnly
    ? allProjects.filter((p) => isProjectManagedByAm(p, cleanEmail, ownedAccountIds))
    : draft.filterAmEmail
      ? allProjects.filter((p) =>
          isProjectManagedByAm(
            p,
            draft.filterAmEmail!,
            new Set(
              accounts
                .filter((a) => a.ownerEmail === draft.filterAmEmail!.toLowerCase())
                .map((a) => a.id),
            ),
          ),
        )
      : allProjects;

  const scopedProjectIds = new Set(scopedProjects.map((p) => p.id));
  const projectNameById = new Map(allProjects.map((p) => [p.id, p.name]));

  const scopedTasks: Array<
    WorkspaceTaskLike & {
      priority: string;
      assignee: string;
      assignedByLabel: string;
      projectName: string;
      dueYmd: string;
      completedYmd: string | null;
      activityYmd: string;
      activityDates: string[];
    }
  > = [];

  tasksSnap.forEach((d) => {
    const data = d.data() as Record<string, unknown>;
    const projectId = str(data.projectId) || null;
    const accountId = str(data.accountId) || null;
    const createdByEmail = str(data.createdByEmail).toLowerCase() || null;
    const assignedByEmail = str(data.assignedByEmail).toLowerCase() || null;

    if (isOpsOnly) {
      const owned =
        (projectId && scopedProjectIds.has(projectId)) ||
        (accountId && ownedAccountIds.has(accountId)) ||
        createdByEmail === cleanEmail ||
        assignedByEmail === cleanEmail;
      if (!owned) return;
    }
    if (draft.filterProjectId && projectId !== draft.filterProjectId) return;

    const assignedTo = data.assignedTo as string | string[] | undefined;
    const assignee =
      str(data.assignedWorkerName) ||
      (typeof assignedTo === "string"
        ? workerNameById.get(assignedTo) || assignedTo
        : Array.isArray(assignedTo)
          ? assignedTo.map((id) => workerNameById.get(id) || id).join(", ")
          : "Unassigned");
    const resolvedAssigner = resolveTaskAssigner({
      assignedByName: str(data.assignedByName) || null,
      assignedByEmail,
      assignedBy: str(data.assignedBy) || null,
      assignedByRole: str(data.assignedByRole) || null,
      createdByName: str(data.createdByName) || null,
      createdByEmail,
      createdBy: str(data.createdBy) || null,
      createdByRole: str(data.createdByRole) || null,
    });
    const dueDateObj = parseDate(data.dueDate);
    const dueYmd = dueDateObj ? cairoYmd(dueDateObj) : "—";
    const status = str(data.status, "assigned");
    const { completedYmd, activityDates, activityYmd } = extractTaskActivitySummary(data, status, dueYmd);

    scopedTasks.push({
      id: d.id,
      title: str(data.title, "Untitled Task"),
      status,
      projectId,
      accountId,
      assignedTo,
      assignedBy: str(data.assignedBy) || null,
      assignedByEmail,
      assignedByName: str(data.assignedByName) || null,
      assignedByRole: str(data.assignedByRole) || null,
      createdBy: str(data.createdBy) || null,
      createdByEmail,
      createdByName: str(data.createdByName) || null,
      createdByRole: str(data.createdByRole) || null,
      dueDate: data.dueDate as WorkspaceTaskLike["dueDate"],
      priority: str(data.priority, "medium"),
      assignee: assignee || "Unassigned",
      assignedByLabel: resolvedAssigner.label,
      projectName: resolveTaskProjectName(
        projectId,
        str(data.projectName, ""),
        str(data.title, "Untitled Task"),
        projectNameById,
        allProjects,
      ),
      dueYmd,
      completedYmd,
      activityYmd,
      activityDates,
    });
  });

  const reportWindow = resolveReportDateWindow(draft, todayYmd);
  const periodTasks = filterTasksByDateWindow(scopedTasks, reportWindow);
  const periodLabelText = formatReportPeriodLabel(reportWindow, `Live Snapshot · ${todayYmd}`);

  if (reportType === "projects_tasks") {
    const activeProjects = scopedProjects.filter((p) => p.status !== "completed" && p.status !== "archived");
    const projectsInPeriodCount = new Set(
      periodTasks.map((t) => t.projectId || t.projectName),
    ).size;
    const openCount = periodTasks.filter((t) => t.status !== "completed").length;
    const reviewCount = periodTasks.filter((t) => t.status === "pending-approval").length;
    const overdueCount = periodTasks.filter(
      (t) => t.status !== "completed" && t.dueYmd !== "—" && t.dueYmd < todayYmd,
    ).length;
    const doneCount = periodTasks.filter((t) => t.status === "completed").length;

    const headers = [
      "Project",
      "Task",
      "Status",
      "Priority",
      "Assignee",
      "Assigned By",
      "Last Activity",
      "Due Date",
    ];
    const rows = [...periodTasks]
      .sort((a, b) => {
        if (!reportWindow) {
          const openDiff = (a.status === "completed" ? 1 : 0) - (b.status === "completed" ? 1 : 0);
          if (openDiff !== 0) return openDiff;
        }
        const ad = a.activityYmd !== "—" ? a.activityYmd : a.dueYmd;
        const bd = b.activityYmd !== "—" ? b.activityYmd : b.dueYmd;
        return bd.localeCompare(ad);
      })
      .map((t) => [
        t.projectName,
        t.title || "Untitled",
        formatStatusLabel(t.status || "assigned"),
        t.priority,
        t.assignee,
        t.assignedByLabel,
        t.activityYmd,
        t.dueYmd,
      ]);

    const assigneeAgg = new Map<string, { total: number; done: number; open: number; overdue: number }>();
    for (const t of periodTasks) {
      const names = (t.assignee || "Unassigned")
        .split(",")
        .map((x) => x.trim())
        .filter(Boolean);
      const effectiveNames = names.length > 0 ? names : ["Unassigned"];
      for (const n of effectiveNames) {
        const cur = assigneeAgg.get(n) ?? { total: 0, done: 0, open: 0, overdue: 0 };
        cur.total += 1;
        if (t.status === "completed") cur.done += 1;
        else {
          cur.open += 1;
          if (t.dueYmd !== "—" && t.dueYmd < todayYmd) cur.overdue += 1;
        }
        assigneeAgg.set(n, cur);
      }
    }
    const maxAssigneeTasks = Math.max(1, ...Array.from(assigneeAgg.values()).map((v) => v.total));
    const breakdowns: AiReportBreakdownItem[] = Array.from(assigneeAgg.entries())
      .sort((a, b) => b[1].total - a[1].total || b[1].done - a[1].done)
      .map(([name, st]) => ({
        label: name,
        value: st.total,
        maxValue: maxAssigneeTasks,
        displayValue: `${st.total} task${st.total === 1 ? "" : "s"}`,
        tone: st.overdue > 0 ? "amber" : st.done === st.total ? "emerald" : "sky",
        badges: [
          `${st.done} completed`,
          ...(st.open > 0 ? [`${st.open} open`] : []),
          ...(st.overdue > 0 ? [`${st.overdue} overdue`] : []),
        ],
      }));

    const title =
      draft.title || (isOpsOnly ? "My Projects & Tasks Delivery Report" : "Studio Projects & Tasks Delivery Report");
    const kpis: AiReportKpi[] = [
      reportWindow
        ? { label: "Projects in Period", value: `${projectsInPeriodCount}/${scopedProjects.length}`, tone: "sky" }
        : { label: "Active Projects", value: `${activeProjects.length}/${scopedProjects.length}`, tone: "sky" },
      { label: "Open Tasks", value: String(openCount) },
      { label: "Review by Sherif", value: String(reviewCount), tone: reviewCount > 0 ? "amber" : "emerald" },
      { label: "Overdue", value: String(overdueCount), tone: overdueCount > 0 ? "red" : "emerald" },
      { label: "Completed", value: String(doneCount), tone: "emerald" },
    ];

    const inProgCount = periodTasks.filter((t) => t.status === "in-progress").length;
    const amEditCount = periodTasks.filter((t) => t.status === "edit").length;
    const assignedOnlyCount = periodTasks.filter((t) => t.status === "assigned").length;
    const charts: AiReportChartSpec[] = [
      {
        id: "ops_stage_donut",
        kind: "donut",
        title: "Task Stage Breakdown",
        centerValue: String(periodTasks.length),
        centerLabel: "Tasks",
        segments: [
          { label: "Completed", value: doneCount, color: "#10b981" },
          { label: "Review by Sherif", value: reviewCount, color: "#f59e0b" },
          { label: "AM Edit", value: amEditCount, color: "#8b5cf6" },
          { label: "In Progress", value: inProgCount, color: "#0ea5e9" },
          { label: "Assigned", value: assignedOnlyCount, color: "#64748b" },
        ],
      },
      {
        id: "ops_team_bar",
        kind: "bar",
        title: "Tasks by Contributor",
        segments: breakdowns.slice(0, 8).map((b) => ({
          label: b.label.split(" ")[0] || b.label,
          value: b.value,
          displayValue: b.displayValue,
          color: b.tone === "amber" ? "#f59e0b" : b.tone === "emerald" ? "#10b981" : "#6366f1",
        })),
      },
    ];

    return {
      reportType,
      title,
      subtitle: isOpsOnly ? "Scoped to Your Workspace" : "Studio-Wide Operations Ledger",
      periodLabel: periodLabelText,
      generatedAt,
      kpis,
      charts,
      breakdownTitle: "Team Delivery Breakdown",
      breakdowns,
      headers,
      rows,
      csvFilename: `mft-projects-tasks-${todayYmd}.csv`,
      markdownSummary: buildMarkdownSummary(title, periodLabelText, kpis, headers, rows),
    };
  }

  // `am_workload` Report (Account Manager Workload + Shared Accounts + Who Assigned What)
  const workloadResult = computeAmWorkloads({
    accounts,
    projects: scopedProjects,
    tasks: periodTasks,
    todayYmd,
  });
  const visibleWorkloads = isOpsOnly
    ? workloadResult.workloads.filter((w) => w.profile.email.toLowerCase() === cleanEmail)
    : workloadResult.workloads;
  const sharedSummary = !isOpsOnly
    ? computeSharedAccountsAndProjects({ accounts, projects: scopedProjects, tasks: periodTasks })
    : { sharedAccounts: [], sharedProjects: [] };
  const assignerCounts = summarizeTaskAssigners(periodTasks);

  const headers = [
    "Account Manager",
    "Accounts",
    "Projects",
    "Open Tasks",
    "Pending Review",
    "Overdue",
    "Completed",
    "Tasks Assigned By",
  ];
  const rows: (string | number)[][] = visibleWorkloads.map((w) => {
    const assignedCount =
      assignerCounts.find((a) => a.name.toLowerCase() === w.profile.name.toLowerCase())?.count ??
      w.tasksAssignedByCount;
    return [
      w.profile.name,
      w.activeAccountsCount,
      w.linkedProjectsCount,
      w.openTasksCount,
      w.pendingReviewCount,
      w.overdueTasksCount,
      w.completedTasksCount,
      assignedCount,
    ];
  });

  if (!isOpsOnly && sharedSummary.sharedAccounts.length > 0) {
    for (const sh of sharedSummary.sharedAccounts) {
      rows.push([
        `Shared: ${sh.displayName}`,
        sh.accounts.length,
        sh.sharedProjectIds.length,
        sh.openTasksCount,
        "—",
        "—",
        "—",
        sh.ownerEmails.join(" + "),
      ]);
    }
  }

  const unassignedProjectsCount = scopedProjects.filter((p) => {
    const hasAcc = (p.accountIds?.length ?? 0) > 0 || Boolean(p.accountId);
    const hasAm = (p.accountManagerEmails?.length ?? 0) > 0 || Boolean(p.accountManagerEmail);
    return !hasAcc && !hasAm;
  }).length;

  const title =
    draft.title || (isOpsOnly ? "My Account Manager Workload Report" : "Account Manager Workload & Attribution Report");
  const kpis: AiReportKpi[] = [
    accounts.length > 0
      ? { label: "Accounts", value: String(accounts.length), tone: "sky" }
      : {
          label: "Unassigned Projects",
          value: String(unassignedProjectsCount),
          tone: unassignedProjectsCount > 0 ? "amber" : "emerald",
        },
    { label: "Managed Projects", value: String(scopedProjects.length) },
    { label: reportWindow ? "Period Tasks" : "Total Tasks", value: String(periodTasks.length) },
    ...(!isOpsOnly
      ? [
          {
            label: "Shared (Both AMs)",
            value: String(sharedSummary.sharedAccounts.length),
            tone: "sky" as const,
          },
        ]
      : []),
    {
      label: "Top Assigner",
      value: assignerCounts[0] ? `${assignerCounts[0].name} (${assignerCounts[0].count})` : "—",
      tone: "emerald",
    },
  ];

  const amBreakdowns: AiReportBreakdownItem[] = visibleWorkloads.map((w) => {
    const totalW = w.openTasksCount + w.completedTasksCount;
    const assignedCount =
      assignerCounts.find((a) => a.name.toLowerCase() === w.profile.name.toLowerCase())?.count ??
      w.tasksAssignedByCount;
    return {
      label: w.profile.name,
      sublabel: `${w.linkedProjectsCount} projects · ${w.activeAccountsCount} accounts`,
      value: totalW,
      displayValue: `${totalW} tasks`,
      tone: w.overdueTasksCount > 0 ? "amber" : "sky",
      badges: [
        `${w.completedTasksCount} done`,
        `${w.openTasksCount} open`,
        ...(w.pendingReviewCount > 0 ? [`${w.pendingReviewCount} review`] : []),
        ...(w.overdueTasksCount > 0 ? [`${w.overdueTasksCount} overdue`] : []),
        `Assigned: ${assignedCount}`,
      ],
    };
  });
  const maxAmTasks = Math.max(1, ...amBreakdowns.map((b) => b.value));
  for (const b of amBreakdowns) b.maxValue = maxAmTasks;

  const charts: AiReportChartSpec[] = [
    {
      id: "am_workload_bar",
      kind: "bar",
      title: "Workload by Account Manager",
      segments: amBreakdowns.map((b) => ({
        label: b.label,
        value: b.value,
        displayValue: b.displayValue,
        color: b.tone === "amber" ? "#f59e0b" : "#6366f1",
      })),
    },
  ];

  return {
    reportType,
    title,
    subtitle: isOpsOnly ? "Your Workspace Accounts, Projects & Assigned Tasks" : "Cross-AM Ownership, Shared Accounts & Who Assigned What",
    periodLabel: periodLabelText,
    generatedAt,
    kpis,
    charts,
    breakdownTitle: "Account Manager Workload",
    breakdowns: amBreakdowns,
    headers,
    rows,
    csvFilename: `mft-am-workload-${todayYmd}.csv`,
    markdownSummary: buildMarkdownSummary(title, periodLabelText, kpis, headers, rows),
  };
}
