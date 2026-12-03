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
  resolveReportDateWindow,
  type ResolvedReportDateWindow,
} from "@/lib/admin/bilingualMatch";
export { filterTasksByDateWindow, resolveReportDateWindow, type ResolvedReportDateWindow };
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
import { getWorkerDisplayName, parseDate } from "@/components/admin/projects/types";

export interface AiReportKpi {
  label: string;
  value: string;
  tone?: "default" | "emerald" | "amber" | "red" | "sky";
}

export interface AiBuiltReport {
  reportType: AdminAiReportType;
  title: string;
  subtitle: string;
  periodLabel: string;
  generatedAt: string;
  kpis: AiReportKpi[];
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

function str(v: unknown, fallback = ""): string {
  return typeof v === "string" ? v.trim() : fallback;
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
): { start: Date; end: Date; label: string } {
  if (customStart && customEnd) {
    return {
      start: new Date(cairoStartOfDayMs(customStart)),
      end: new Date(cairoEndOfDayMs(customEnd)),
      label: `${customStart} → ${customEnd}`,
    };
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
  if (role === "ops_admin" && HR_REPORTS.has(reportType)) {
    throw new Error("HR & Payroll reports are restricted to HR Admin and Super Admin.");
  }
  if (role === "hr_admin" && OPS_REPORTS.has(reportType)) {
    throw new Error("Operations & Account Manager reports are restricted to Account Managers and Super Admin.");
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

    const title = draft.title || "Attendance & Work Sessions Report";
    const kpis: AiReportKpi[] = [
      { label: "Approved Staff", value: String(workers.length) },
      { label: "Workdays Logged", value: String(totalShifts), tone: "sky" },
      { label: "Total Hours", value: `${round1(totalHours)}h`, tone: "emerald" },
      { label: "Late Arrivals", value: String(totalLate), tone: totalLate > 0 ? "amber" : "emerald" },
      { label: "Approved OT", value: `${round1(totalOtHours)}h`, tone: "sky" },
    ];

    return {
      reportType,
      title,
      subtitle: "Live HR-POL-2026 Attendance Summary",
      periodLabel,
      generatedAt,
      kpis,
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
        approvedReimbTotal += num(data.amount, 0);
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
    const kpis: AiReportKpi[] = [
      { label: "Staff Evaluated", value: String(workers.length) },
      { label: "Total Net Payroll", value: formatMoney(grandNet), tone: "emerald" },
      { label: "Approved OT Pay", value: formatMoney(grandOtPay), tone: "sky" },
      { label: "Total Deductions", value: formatMoney(grandDeductions), tone: grandDeductions > 0 ? "amber" : "default" },
      { label: "Approved Reimbursements", value: formatMoney(approvedReimbTotal) },
    ];

    return {
      reportType,
      title,
      subtitle: settings.policy2026Enabled !== false ? "HR-POL-2026 Active Calculation" : "Legacy Payroll Calculation",
      periodLabel,
      generatedAt,
      kpis,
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
    const exPeriodLabel = reportWindow
      ? `${reportWindow.label} · ${reportWindow.fromDate} → ${reportWindow.toDate}`
      : `As of ${todayYmd}`;
    const kpis: AiReportKpi[] = [
      { label: "Pending Exceptions", value: String(pendingEx), tone: pendingEx > 0 ? "amber" : "emerald" },
      { label: "Approved Exceptions", value: String(approvedEx), tone: "emerald" },
      { label: "Pending Claims", value: String(pendingReimb), tone: pendingReimb > 0 ? "amber" : "emerald" },
      { label: "Total Claims Value", value: formatMoney(reimbEgp), tone: "sky" },
    ];

    return {
      reportType,
      title,
      subtitle: "All Studio Exceptions, Overtime, Leave & Expense Claims",
      periodLabel: exPeriodLabel,
      generatedAt,
      kpis,
      headers,
      rows,
      csvFilename: `mft-exceptions-reimbursements-${todayYmd}.csv`,
      markdownSummary: buildMarkdownSummary(title, `As of ${todayYmd}`, kpis, headers, rows),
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
      activityYmd: string;
      activityDates: string[];
    }
  > = [];

  tasksSnap.forEach((d) => {
    const data = d.data();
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

    const createdAtYmd = parseYmdSafe(data.createdAt);
    const updatedAtYmd = parseYmdSafe(data.updatedAt);
    const completedAtYmd = parseYmdSafe(data.completedAt);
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
      completedAtYmd,
      updatedAtYmd,
      ...subYmds,
      ...editYmds,
      createdAtYmd,
      assignedAtYmd,
    ].filter((x): x is string => Boolean(x));
    const activityYmd =
      pickLatestYmd(activityDates) ?? (dueYmd !== "—" ? dueYmd : "—");

    scopedTasks.push({
      id: d.id,
      title: str(data.title, "Untitled Task"),
      status: str(data.status, "assigned"),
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
      projectName: (projectId ? projectNameById.get(projectId) : null) || str(data.projectName, "General"),
      dueYmd,
      activityYmd,
      activityDates,
    });
  });

  const reportWindow = resolveReportDateWindow(draft, todayYmd);
  const periodTasks = filterTasksByDateWindow(scopedTasks, reportWindow);
  const periodLabelText = reportWindow
    ? `${reportWindow.label} · ${reportWindow.fromDate} → ${reportWindow.toDate}`
    : `Live Snapshot · ${todayYmd}`;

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
    const formatStatusLabel = (s: string) =>
      s === "pending-approval" ? "Review by Sherif" : s === "edit" ? "AM Edit" : s || "assigned";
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

    return {
      reportType,
      title,
      subtitle: isOpsOnly ? "Scoped to Your Workspace" : "Studio-Wide Operations Ledger",
      periodLabel: periodLabelText,
      generatedAt,
      kpis,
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

  return {
    reportType,
    title,
    subtitle: isOpsOnly ? "Your Workspace Accounts, Projects & Assigned Tasks" : "Cross-AM Ownership, Shared Accounts & Who Assigned What",
    periodLabel: periodLabelText,
    generatedAt,
    kpis,
    headers,
    rows,
    csvFilename: `mft-am-workload-${todayYmd}.csv`,
    markdownSummary: buildMarkdownSummary(title, periodLabelText, kpis, headers, rows),
  };
}
