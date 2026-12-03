"use client";

import { useEffect, useState, useMemo, useRef } from "react";
import { collection, onSnapshot, Timestamp } from "firebase/firestore";
import { auth, db } from "@/lib/firebase";
import { downloadCsv } from "@/lib/admin/csv";
import { effectiveSessionWorkMs, sessionHours } from "@/lib/admin/workTime";
import { CAIRO_TZ, addDaysToYmd, cairoYmd, formatCairoTime } from "@/lib/admin/cairoTime";
import { DEFAULT_HR_SETTINGS, isLateTodayHtml, type HrSettings } from "@/lib/admin/hrReports";
import {
  subscribeApprovedPolicyRequests,
  subscribeHrSettings,
  type ApprovedRequestRow,
} from "@/lib/admin/hrSettings";
import { DEPARTMENTS } from "@/lib/admin/constants";
import { getStaffRoleBadgeLabel, isStaffShiftRole, type StaffShiftRole } from "@/lib/admin/staffShiftLifecycle";
import { useUrlState } from "@/lib/admin/useUrlState";
import { toast } from "@/lib/admin/feedback";
import { EmptyState, PageHeader, SkeletonRows, STATE_ICONS } from "@/components/admin/ui/States";
import { ChartCard, AreaTrend, DonutBreakdown } from "@/components/admin/ui/Charts";
import ModalPortal from "@/components/admin/ui/ModalPortal";
import ManualSessionModal, { type ManualSessionTarget } from "@/components/admin/hr/ManualSessionModal";

interface WorkSession {
  id: string;
  workerId?: string;
  workerName?: string;
  workerEmail?: string;
  date?: string;
  loginTime?: Timestamp | null;
  logoutTime?: Timestamp | null;
  startTime?: Timestamp | null;
  segmentStartAt?: Timestamp | null;
  lastLoginTime?: Timestamp | null;
  lastUpdated?: Timestamp | null;
  totalWorkTime?: number;
  bankedWorkTime?: number;
  standardHours?: number;
  overtimeMinutes?: number;
  allowedShiftMs?: number;
  autoClockedOut?: boolean;
  autoClockOutReason?: string | null;
  isActive?: boolean;
  isExternalMission?: boolean;
  attendanceStatus?: string;
  department?: string;
  role?: string;
  staffRole?: StaffShiftRole;
  isLate?: boolean;
  latePenalty?: number;
  presenceStatus?: "active" | "idle" | "offline";
  lastActiveCheckAt?: Timestamp | null;
  missedCheckInAt?: Timestamp | null;
  currentTaskTitle?: string;
  currentTaskNote?: string;
  shiftNote?: string | null;
  checkIns?: Array<{
    timestamp: string;
    taskId?: string;
    taskTitle?: string;
    note?: string;
    workerName?: string;
  }>;
}

interface WorkerOpt {
  id: string;
  firstName: string;
  lastName: string;
  email?: string;
  department?: string;
  role?: string;
  expectedHours?: number;
  status?: string;
}

function formatRole(role: string | undefined) {
  if (!role) return "";
  return role
    .split("-")
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

function ymd(d: Date) {
  return cairoYmd(d);
}

function isLateSession(s: WorkSession, settings: HrSettings) {
  if (s.startTime?.toDate || s.loginTime?.toDate) {
    return isLateTodayHtml(s, settings);
  }
  return Boolean(s.isLate || s.attendanceStatus === "late" || s.attendanceStatus === "very-late");
}

function time(t?: Timestamp | null) {
  return t ? formatCairoTime(t.toDate()) : "—";
}

function isStaleUnclosedSession(s: WorkSession, todayCairo: string) {
  return Boolean(s.isActive && !s.isExternalMission && s.date && s.date < todayCairo);
}

function isLiveTodayActiveSession(s: WorkSession, todayCairo: string) {
  return Boolean(
    s.isActive &&
      !s.isExternalMission &&
      Boolean(s.loginTime || s.startTime) &&
      (!s.date || s.date >= todayCairo),
  );
}

function Svg({ d, className = "h-4 w-4" }: { d: string; className?: string }) {
  return (
    <svg className={className} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}>
      <path strokeLinecap="round" strokeLinejoin="round" d={d} />
    </svg>
  );
}

const QUICK = [
  { key: "today", label: "Today" },
  { key: "7", label: "7 days" },
  { key: "30", label: "30 days" },
  { key: "month", label: "This month" },
  { key: "", label: "All" },
];

const PAGE_SIZE = 50;

export default function AdminWorkSessionsPage() {
  const [sessions, setSessions] = useState<WorkSession[]>([]);
  const [workers, setWorkers] = useState<WorkerOpt[]>([]);
  const [approvedRequests, setApprovedRequests] = useState<ApprovedRequestRow[]>([]);
  const [hrSettings, setHrSettings] = useState<HrSettings>(DEFAULT_HR_SETTINGS);
  const [liveNowMs, setLiveNowMs] = useState(() => Date.now());
  const [loading, setLoading] = useState(true);
  const [workerFilter, setWorkerFilter] = useUrlState("worker");
  const [departmentFilter, setDepartmentFilter] = useUrlState("dept");
  const [dateFrom, setDateFrom] = useUrlState("from");
  const [dateTo, setDateTo] = useUrlState("to");
  const [statusFilter, setStatusFilter] = useUrlState("status");
  const [viewType, setViewType] = useUrlState("view", "sessions");
  const [manualPickerOpen, setManualPickerOpen] = useState(false);
  const [manualPickerWorkerId, setManualPickerWorkerId] = useState("");
  const [manualSessionTarget, setManualSessionTarget] = useState<{
    worker: {
      id: string;
      firstName?: string;
      lastName?: string;
      email?: string;
      department?: string;
      role?: string;
      expectedHours?: number;
    };
    existing: ManualSessionTarget | null;
  } | null>(null);

  useEffect(() => subscribeHrSettings(setHrSettings), []);
  useEffect(() => subscribeApprovedPolicyRequests(setApprovedRequests), []);

  const approvedOtByKey = useMemo(() => {
    const map = new Map<string, number>();
    for (const r of approvedRequests) {
      if (r.type !== "overtime" || !r.workerId || !r.exceptionDate) continue;
      const mins = Number(r.lateMinutes ?? r.overtimeMinutes ?? 0) || 0;
      if (mins > 0) {
        const key = `${r.workerId}|${r.exceptionDate}`;
        map.set(key, (map.get(key) ?? 0) + mins);
      }
    }
    return map;
  }, [approvedRequests]);

  useEffect(() => {
    const id = window.setInterval(() => setLiveNowMs(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);

  const todayCairo = cairoYmd(liveNowMs);
  const stdHours = hrSettings.standardHours || 8;
  const filterKey = `${workerFilter}|${departmentFilter}|${dateFrom}|${dateTo}|${statusFilter}|${viewType}`;
  const [pagedState, setPagedState] = useState<{ key: string; count: number }>({ key: filterKey, count: 1 });
  const effectivePage = pagedState.key === filterKey ? pagedState.count : 1;

  useEffect(() => {
    return onSnapshot(
      collection(db, "workSessions"),
      (snap) => {
        const list: WorkSession[] = [];
        snap.forEach((d) => list.push({ id: d.id, ...d.data() } as WorkSession));
        list.sort((a, b) => (b.date || "").localeCompare(a.date || "") || (b.loginTime?.toMillis?.() ?? 0) - (a.loginTime?.toMillis?.() ?? 0));
        setSessions(list);
        setLoading(false);
      },
      (err) => {
        setLoading(false);
        toast.error("Couldn't load sessions", { description: err.message });
      },
    );
  }, []);

  useEffect(() => {
    return onSnapshot(collection(db, "workers"), (snap) => {
      const list: WorkerOpt[] = [];
      snap.forEach((d) => list.push({ id: d.id, ...d.data() } as WorkerOpt));
      list.sort((a, b) => `${a.firstName} ${a.lastName}`.localeCompare(`${b.firstName} ${b.lastName}`));
      setWorkers(list);
    });
  }, []);

  // Merge workers directory with unique HR / Account Manager staff seen in `sessions`
  const workerFilterOptions = useMemo(() => {
    const map = new Map<string, { id: string; label: string; isStaff: boolean }>();
    for (const w of workers) {
      map.set(w.id, { id: w.id, label: `${w.firstName} ${w.lastName}`.trim(), isStaff: false });
    }
    for (const s of sessions) {
      if (!s.workerId || map.has(s.workerId)) continue;
      const baseName = (s.workerName || s.workerEmail || s.workerId).trim();
      const suffix = isStaffShiftRole(s.staffRole) ? ` (${getStaffRoleBadgeLabel(s.staffRole)})` : "";
      map.set(s.workerId, {
        id: s.workerId,
        label: `${baseName}${suffix}`,
        isStaff: isStaffShiftRole(s.staffRole),
      });
    }
    return Array.from(map.values()).sort((a, b) => {
      if (a.isStaff !== b.isStaff) return a.isStaff ? -1 : 1;
      return a.label.localeCompare(b.label);
    });
  }, [workers, sessions]);

  const applyQuick = (key: string) => {
    const today = cairoYmd();
    if (key === "") {
      setDateFrom("");
      setDateTo("");
      return;
    }
    const startStr =
      key === "today"
        ? today
        : key === "month"
          ? `${today.slice(0, 7)}-01`
          : addDaysToYmd(today, -(Number(key) - 1));
    setDateFrom(startStr);
    setDateTo(today);
  };
  const activeQuick = useMemo(() => {
    const today = todayCairo;
    if (!dateFrom && !dateTo) return "";
    if (dateTo !== today) return null;
    for (const q of QUICK) {
      if (!q.key) continue;
      const startStr =
        q.key === "today"
          ? today
          : q.key === "month"
            ? `${today.slice(0, 7)}-01`
            : addDaysToYmd(today, -(Number(q.key) - 1));
      if (startStr === dateFrom) return q.key;
    }
    return null;
  }, [dateFrom, dateTo, todayCairo]);

  const filtered = useMemo(() => {
    return sessions.filter((s) => {
      if (workerFilter && s.workerId !== workerFilter) return false;
      if (departmentFilter && (s.department || "") !== departmentFilter) return false;
      const d = s.date || "";
      if (dateFrom && d && d < dateFrom) return false;
      if (dateTo && d && d > dateTo) return false;
      if (statusFilter === "late" && !isLateSession(s, hrSettings)) return false;
      if (statusFilter === "active" && (!isLiveTodayActiveSession(s, todayCairo) || s.presenceStatus === "idle")) return false;
      if (statusFilter === "idle" && (!isLiveTodayActiveSession(s, todayCairo) || s.presenceStatus !== "idle")) return false;
      if (statusFilter === "overtime") {
        const approvedOtMins = s.workerId && s.date ? (approvedOtByKey.get(`${s.workerId}|${s.date}`) ?? 0) : 0;
        const h = sessionHours(s, liveNowMs, { standardHours: stdHours, approvedOvertimeMinutes: approvedOtMins });
        const approvedOtH = s.isExternalMission ? 0 : Math.min(Math.max(0, h - stdHours), approvedOtMins / 60);
        if (approvedOtH <= 0) return false;
      }
      return true;
    });
  }, [sessions, workerFilter, departmentFilter, dateFrom, dateTo, statusFilter, hrSettings, liveNowMs, stdHours, todayCairo, approvedOtByKey]);

  const summary = useMemo(() => {
    let totalMs = 0;
    const workersSet = new Set<string>();
    let late = 0;
    let active = 0;
    let idle = 0;
    let ot = 0;
    for (const s of filtered) {
      const approvedOtMins = s.workerId && s.date ? (approvedOtByKey.get(`${s.workerId}|${s.date}`) ?? 0) : 0;
      const ms = effectiveSessionWorkMs(s, liveNowMs, {
        standardHours: stdHours,
        approvedOvertimeMinutes: approvedOtMins,
      });
      totalMs += ms;
      if (s.workerId) workersSet.add(s.workerId);
      if (isLateSession(s, hrSettings)) late += 1;
      if (isLiveTodayActiveSession(s, todayCairo)) {
        if (s.presenceStatus === "idle") idle += 1;
        else active += 1;
      }
      if (!s.isExternalMission && approvedOtMins > 0) {
        ot += Math.min(Math.max(0, ms / 3600000 - stdHours), approvedOtMins / 60);
      }
    }
    const totalH = Math.round((totalMs / 3600000) * 10) / 10;
    const avg = filtered.length > 0 ? Math.round((totalMs / filtered.length / 3600000) * 10) / 10 : 0;
    return { totalH, count: filtered.length, workers: workersSet.size, late, active, idle, avg, ot: Math.round(ot * 10) / 10 };
  }, [filtered, liveNowMs, hrSettings, stdHours, todayCairo, approvedOtByKey]);

  const totalsByWorker = useMemo(() => {
    const map: Record<string, { name: string; dept?: string; role?: string; staffRole?: StaffShiftRole; hours: number; sessions: number; late: number; ot: number }> = {};
    for (const s of filtered) {
      const id = s.workerId || "unknown";
      if (!map[id]) map[id] = { name: s.workerName || id, dept: s.department, role: s.role, staffRole: isStaffShiftRole(s.staffRole) ? s.staffRole : undefined, hours: 0, sessions: 0, late: 0, ot: 0 };
      if (!map[id].staffRole && isStaffShiftRole(s.staffRole)) map[id].staffRole = s.staffRole;
      const approvedOtMins = s.workerId && s.date ? (approvedOtByKey.get(`${s.workerId}|${s.date}`) ?? 0) : 0;
      const h = sessionHours(s, liveNowMs, {
        standardHours: stdHours,
        approvedOvertimeMinutes: approvedOtMins,
      });
      map[id].hours += h;
      map[id].sessions += 1;
      if (!s.isExternalMission && approvedOtMins > 0) {
        map[id].ot += Math.min(Math.max(0, h - stdHours), approvedOtMins / 60);
      }
      if (isLateSession(s, hrSettings)) map[id].late += 1;
    }
    return Object.entries(map).sort((a, b) => b[1].hours - a[1].hours);
  }, [filtered, liveNowMs, hrSettings, stdHours, approvedOtByKey]);
  const maxWorkerHours = Math.max(1, ...totalsByWorker.map(([, t]) => t.hours));

  const exportCsv = () => {
    const rows: (string | number)[][] = [[
      "Worker",
      "Department",
      "Role",
      "Date",
      "Login",
      "Logout",
      "Hours",
      "Late Status",
      "Active Status",
      "2h Presence",
      "Current Task",
      "Check-in Note"
    ]];
    for (const s of filtered) {
      const stale = isStaleUnclosedSession(s, todayCairo);
      const approvedOtMins = s.workerId && s.date ? (approvedOtByKey.get(`${s.workerId}|${s.date}`) ?? 0) : 0;
      rows.push([
        s.workerName || "",
        s.department || "",
        s.role || "",
        s.date || "",
        s.loginTime ? s.loginTime.toDate().toLocaleString("en-US", { timeZone: CAIRO_TZ }) : "",
        s.logoutTime
          ? s.logoutTime.toDate().toLocaleString("en-US", { timeZone: CAIRO_TZ })
          : stale
            ? "Unclosed (Pending Auto Clock-Out)"
            : s.isActive
              ? "Active"
              : "",
        sessionHours(s, liveNowMs, { standardHours: stdHours, approvedOvertimeMinutes: approvedOtMins }).toFixed(2),
        isLateSession(s, hrSettings) ? "Late" : "On-Time",
        isLiveTodayActiveSession(s, todayCairo) ? "yes" : "no",
        stale ? "Unclosed (Past Day)" : s.isActive ? (s.presenceStatus === "idle" ? "Idle (Missed Check-in)" : "Active (Verified)") : "Offline",
        s.currentTaskTitle || "",
        s.currentTaskNote || "",
      ]);
    }
    downloadCsv(rows, `work_sessions_${ymd(new Date())}.csv`);
    toast.success(`Exported ${filtered.length} sessions`);
  };

  const [showAnalytics, setShowAnalytics] = useState(false);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const filtersRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!filtersOpen) return;
    const onDown = (e: MouseEvent) => {
      if (filtersRef.current && !filtersRef.current.contains(e.target as Node)) {
        setFiltersOpen(false);
      }
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [filtersOpen]);

  const dailyHoursTrend = useMemo(() => {
    const map = new Map<string, { date: string; Hours: number; Overtime: number }>();
    const sorted = [...filtered].sort((a, b) => (a.date || "").localeCompare(b.date || ""));
    for (const s of sorted) {
      const d = s.date || "Unknown";
      const label = d.length === 10 ? d.slice(5) : d;
      if (!map.has(label)) map.set(label, { date: label, Hours: 0, Overtime: 0 });
      const entry = map.get(label)!;
      const approvedOtMins = s.workerId && s.date ? (approvedOtByKey.get(`${s.workerId}|${s.date}`) ?? 0) : 0;
      const h = sessionHours(s, liveNowMs, {
        standardHours: stdHours,
        approvedOvertimeMinutes: approvedOtMins,
      });
      const otH = !s.isExternalMission && approvedOtMins > 0
        ? Math.min(Math.max(0, h - stdHours), approvedOtMins / 60)
        : 0;
      entry.Hours = Math.round((entry.Hours + h) * 10) / 10;
      entry.Overtime = Math.round((entry.Overtime + otH) * 10) / 10;
    }
    return Array.from(map.values()).slice(-14);
  }, [filtered, liveNowMs, stdHours, approvedOtByKey]);

  const punctualitySlices = useMemo(() => {
    let onTime = 0;
    let late = 0;
    let veryLate = 0;
    for (const s of filtered) {
      if (s.attendanceStatus === "very-late") veryLate += 1;
      else if (isLateSession(s, hrSettings)) late += 1;
      else onTime += 1;
    }
    return [
      { key: "on-time", label: "On-Time", value: onTime, color: "#10b981" },
      { key: "late", label: "Late (11–12)", value: late, color: "#f59e0b" },
      { key: "very-late", label: "Very Late (12+)", value: veryLate, color: "#ef4444" },
    ];
  }, [filtered, hrSettings]);

  const hasFilters = !!(workerFilter || departmentFilter || dateFrom || dateTo || statusFilter);
  const activeFilterCount =
    (workerFilter ? 1 : 0) +
    (departmentFilter ? 1 : 0) +
    (statusFilter ? 1 : 0) +
    (dateFrom || dateTo ? 1 : 0);
  const pageItems = filtered.slice(0, effectivePage * PAGE_SIZE);

  return (
    <div className="space-y-4">
      <PageHeader
        title="Work Sessions & Shift Telemetry"
        description="Real-time clock-in / clock-out logs, 2-hour station verification, overtime, and punctuality analytics."
        actions={
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => {
                const activeWorkers = workers.filter((w) => !w.status || w.status === "approved");
                const preselected = activeWorkers.find((w) => w.id === workerFilter);
                if (preselected) {
                  setManualSessionTarget({ worker: preselected, existing: null });
                } else {
                  setManualPickerWorkerId(activeWorkers[0]?.id ?? "");
                  setManualPickerOpen(true);
                }
              }}
              disabled={workers.filter((w) => !w.status || w.status === "approved").length === 0}
              className="inline-flex items-center gap-1.5 rounded-xl bg-zinc-900 px-3.5 py-2 text-xs font-semibold text-white hover:bg-red-600 transition-colors cursor-pointer disabled:opacity-50"
            >
              + Log Manual Shift
            </button>
            <button
              type="button"
              onClick={() => setShowAnalytics((v) => !v)}
              className="brutal-btn-outline normal-case tracking-normal"
            >
              <span>{showAnalytics ? "Hide Analytics" : "Shift Insights"}</span>
            </button>
            <button type="button" onClick={exportCsv} disabled={!filtered.length} className="brutal-btn-outline normal-case tracking-normal disabled:opacity-50">
              <Svg d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" /> Export CSV
            </button>
          </div>
        }
      />

      {/* Interactive Summary KPI Strip */}
      <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
        {[
          { label: "Hours logged", value: `${summary.totalH}h`, tone: "bg-red-500", filter: "" },
          { label: "Sessions", value: summary.count, tone: "bg-zinc-400", filter: "" },
          { label: "Active (2h OK)", value: summary.active, tone: "bg-emerald-500", filter: "active" },
          { label: "Idle (Missed check)", value: summary.idle, tone: summary.idle > 0 ? "bg-red-600" : "bg-zinc-300", filter: "idle" },
          { label: "Late arrivals", value: summary.late, tone: "bg-amber-500", filter: "late" },
          { label: "Overtime", value: `${summary.ot}h`, tone: "bg-violet-500", filter: "overtime" },
        ].map((s) => {
          const isSelected = statusFilter === s.filter && s.filter !== "";
          return (
            <button
              key={s.label}
              type="button"
              onClick={() => setStatusFilter(statusFilter === s.filter ? "" : s.filter)}
              className={`ui-card ui-card-hover relative overflow-hidden px-4 py-3 text-left cursor-pointer ${
                isSelected ? "ring-2 ring-zinc-900 bg-zinc-50/70" : ""
              }`}
            >
              <span className={`absolute left-0 top-0 h-full w-1 ${s.tone}`} />
              <p className="text-[11px] font-medium text-zinc-500">{s.label}</p>
              <p className="mt-1 font-code text-xl font-bold tracking-tight text-zinc-900">{loading ? "–" : s.value}</p>
            </button>
          );
        })}
      </div>

      {/* Collapsible Shift Analytics Row */}
      {showAnalytics && !loading && filtered.length > 0 && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 animate-fade-in">
          <ChartCard
            className="lg:col-span-7"
            title="Daily Logged Hours & Overtime Velocity"
            subtitle="Total verified work hours and overtime across recent shift dates"
            badge={
              <span className="rounded-md bg-zinc-100 px-2 py-0.5 font-code text-[10px] font-semibold text-zinc-600">
                Avg {summary.avg}h / session
              </span>
            }
          >
            {dailyHoursTrend.length === 0 ? (
              <div className="flex h-44 items-center justify-center text-xs text-zinc-400">
                No session dates in current range
              </div>
            ) : (
              <AreaTrend
                data={dailyHoursTrend}
                xKey="date"
                series={[
                  { key: "Hours", label: "Total Hours", color: "#dc2626" },
                  { key: "Overtime", label: "Overtime (>8h)", color: "#8b5cf6" },
                ]}
                height={200}
                description="Daily hours trend chart"
              />
            )}
          </ChartCard>

          <ChartCard
            className="lg:col-span-5"
            title="Shift Punctuality Breakdown"
            subtitle="On-time vs late clock-ins (10:00 AM baseline)"
          >
            <DonutBreakdown
              slices={punctualitySlices}
              centerLabel="Sessions"
              centerValue={String(filtered.length)}
              size={165}
              description="Punctuality breakdown chart"
            />
          </ChartCard>
        </div>
      )}

      {/* Single-Row Executive Filter Bar */}
      <div className="ui-card flex flex-wrap items-center gap-2.5 p-3">
        <div className="flex flex-wrap gap-1 rounded-xl border border-zinc-200 bg-zinc-100/80 p-0.5">
          {QUICK.map((q) => (
            <button
              key={q.key || "all"}
              type="button"
              onClick={() => applyQuick(q.key)}
              className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition-all cursor-pointer ${activeQuick === q.key ? "bg-white text-zinc-900 shadow-2xs" : "text-zinc-500 hover:text-zinc-800"}`}
            >
              {q.label}
            </button>
          ))}
        </div>

        <div className="relative" ref={filtersRef}>
          <button
            type="button"
            aria-expanded={filtersOpen}
            onClick={() => setFiltersOpen((v) => !v)}
            className={`brutal-btn-outline ${activeFilterCount > 0 ? "!border-zinc-900 !text-zinc-900" : ""}`}
          >
            <span>Filters</span>
            {activeFilterCount > 0 && (
              <span className="rounded-full bg-zinc-900 px-1.5 py-0.5 text-[10px] font-bold text-white">
                {activeFilterCount}
              </span>
            )}
            <span className="text-[10px] opacity-60">▾</span>
          </button>
          {filtersOpen && (
            <div className="absolute left-0 top-full z-40 mt-1.5 w-80 space-y-3 rounded-xl border border-zinc-200 bg-white p-3.5 shadow-xl dark:border-zinc-700 dark:bg-zinc-900">
              <div>
                <label className="mb-1 block text-[11px] font-semibold text-zinc-500">Custom Date Range</label>
                <div className="flex items-center gap-1.5">
                  <input type="date" value={dateFrom} onChange={(e) => setDateFrom(e.target.value)} className="brutal-input flex-1 font-code text-xs" aria-label="From date" />
                  <span className="text-[11px] text-zinc-400">–</span>
                  <input type="date" value={dateTo} onChange={(e) => setDateTo(e.target.value)} className="brutal-input flex-1 font-code text-xs" aria-label="To date" />
                </div>
              </div>
              <div>
                <label className="mb-1 block text-[11px] font-semibold text-zinc-500">Worker &amp; Staff</label>
                <select value={workerFilter} onChange={(e) => setWorkerFilter(e.target.value)} aria-label="Filter by worker" className="brutal-input w-full text-xs">
                  <option value="">All workers &amp; staff</option>
                  {workerFilterOptions.map((opt) => (
                    <option key={opt.id} value={opt.id}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="mb-1 block text-[11px] font-semibold text-zinc-500">Department</label>
                  <select value={departmentFilter} onChange={(e) => setDepartmentFilter(e.target.value)} aria-label="Filter by department" className="brutal-input w-full text-xs">
                    <option value="">All</option>
                    {DEPARTMENTS.map((d) => (
                      <option key={d.value} value={d.value}>
                        {d.label}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="mb-1 block text-[11px] font-semibold text-zinc-500">Status</label>
                  <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)} aria-label="Filter by session status" className="brutal-input w-full text-xs">
                    <option value="">Any status</option>
                    <option value="active">Active (2h OK)</option>
                    <option value="idle">Idle / Missed</option>
                    <option value="late">Late arrivals</option>
                    <option value="overtime">Overtime (&gt;8h)</option>
                  </select>
                </div>
              </div>
              <p className="border-t border-zinc-100 pt-2 text-[10.5px] leading-relaxed text-zinc-400 dark:border-zinc-800">
                Work starts 10:00 · Late 11:00–12:00 (−0.25d) · Very late 12:00+ (−0.5d) · OT &gt; 8h
              </p>
              {hasFilters && (
                <button
                  type="button"
                  onClick={() => {
                    setWorkerFilter("");
                    setDepartmentFilter("");
                    setDateFrom("");
                    setDateTo("");
                    setStatusFilter("");
                  }}
                  className="w-full rounded-lg border border-zinc-200 py-1.5 text-xs font-semibold text-red-600 hover:bg-red-50 cursor-pointer"
                >
                  Reset all filters
                </button>
              )}
            </div>
          )}
        </div>

        {hasFilters && (
          <button
            type="button"
            onClick={() => {
              setWorkerFilter("");
              setDepartmentFilter("");
              setDateFrom("");
              setDateTo("");
              setStatusFilter("");
            }}
            className="px-2 text-xs font-semibold text-red-600 hover:underline cursor-pointer"
          >
            Reset
          </button>
        )}

        <div className="flex gap-1 rounded-xl border border-zinc-200 bg-zinc-100/80 p-0.5 ml-auto">
          {[
            ["sessions", "Sessions Log"],
            ["totals", "Per Worker Totals"],
          ].map(([k, l]) => (
            <button
              key={k}
              type="button"
              onClick={() => setViewType(k)}
              className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition-all cursor-pointer ${viewType === k ? "bg-white text-zinc-900 shadow-2xs" : "text-zinc-500 hover:text-zinc-800"}`}
            >
              {l}
            </button>
          ))}
        </div>
      </div>

      <div className="ui-card overflow-hidden">
        {loading ? (
          <SkeletonRows rows={8} cols={5} />
        ) : filtered.length === 0 ? (
          <EmptyState icon={STATE_ICONS.clock} title="No sessions match" description={hasFilters ? "Try widening the date range or clearing filters." : "Sessions appear here when workers clock in from the app."} />
        ) : viewType === "sessions" ? (
          <>
            <div
              tabIndex={0}
              role="region"
              aria-labelledby="work-sessions-caption"
              className="mft-table-wrapper"
            >
              <table className="w-full min-w-[960px] text-sm">
                <caption id="work-sessions-caption" className="sr-only">
                  Worker shift sessions and clock-in logs
                </caption>
                <thead className="border-b border-zinc-100 bg-zinc-50/95 text-left text-[11px] font-semibold text-zinc-500">
                  <tr>
                    <th scope="col" className="px-4 py-2.5">Worker</th>
                    <th scope="col" className="px-4 py-2.5">Date</th>
                    <th scope="col" className="px-4 py-2.5">Clock in</th>
                    <th scope="col" className="px-4 py-2.5">Clock out</th>
                    <th scope="col" className="px-4 py-2.5">Hours</th>
                    <th scope="col" className="px-4 py-2.5">2h Presence &amp; Active Task</th>
                    <th scope="col" className="px-4 py-2.5">Status</th>
                    <th scope="col" className="px-4 py-2.5 text-end">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-100">
                  {pageItems.map((s) => {
                    const approvedOtMins = s.workerId && s.date ? (approvedOtByKey.get(`${s.workerId}|${s.date}`) ?? 0) : 0;
                    const h = sessionHours(s, liveNowMs, {
                      standardHours: stdHours,
                      approvedOvertimeMinutes: approvedOtMins,
                    });
                    const ot = !s.isExternalMission && approvedOtMins > 0
                      ? Math.min(Math.max(0, h - stdHours), approvedOtMins / 60)
                      : 0;
                    const late = isLateSession(s, hrSettings);
                    const stale = isStaleUnclosedSession(s, todayCairo);
                    const liveActive = isLiveTodayActiveSession(s, todayCairo);
                    return (
                      <tr key={s.id} className="transition-colors hover:bg-zinc-50">
                        <td className="px-4 py-3">
                          <button type="button" onClick={() => s.workerId && setWorkerFilter(s.workerId)} className="text-left cursor-pointer" title="Filter by this worker">
                            <div className="flex items-center gap-1.5">
                              <p className="font-medium text-zinc-900 hover:text-red-600">{s.workerName || "Unknown worker"}</p>
                              {isStaffShiftRole(s.staffRole) && (
                                <span
                                  className={`rounded-md border px-1.5 py-0.5 text-[10px] font-bold ${
                                    s.staffRole === "hr_admin"
                                      ? "border-emerald-200 bg-emerald-50 text-emerald-700"
                                      : "border-sky-200 bg-sky-50 text-sky-700"
                                  }`}
                                >
                                  {getStaffRoleBadgeLabel(s.staffRole)}
                                </span>
                              )}
                            </div>
                            <p className="text-[11px] text-zinc-500">{[formatRole(s.role), s.department].filter(Boolean).join(" · ")}</p>
                          </button>
                        </td>
                        <td className="px-4 py-3 text-zinc-700">{s.date ? new Date(s.date + "T12:00:00").toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric" }) : "—"}</td>
                        <td className={`px-4 py-3 tabular-nums ${late ? "font-semibold text-amber-600" : "text-zinc-700"}`}>{time(s.loginTime || s.startTime)}</td>
                        <td className="px-4 py-3 tabular-nums text-zinc-700">
                          {s.logoutTime ? (
                            time(s.logoutTime)
                          ) : stale ? (
                            <span className="text-amber-600 font-medium">Unclosed (Pending Auto Clock-Out)</span>
                          ) : liveActive ? (
                            <span className="text-emerald-600">Working…</span>
                          ) : (
                            "—"
                          )}
                        </td>
                        <td className="px-4 py-3">
                          <div className="flex items-center gap-2">
                            <div className="h-1.5 w-16 overflow-hidden rounded-full bg-zinc-100">
                              <div className={`h-full rounded-full ${ot ? "bg-violet-500" : "bg-red-500"}`} style={{ width: `${Math.min(100, (h / 10) * 100)}%` }} />
                            </div>
                            <span className="tabular-nums font-semibold text-zinc-900">{h.toFixed(1)}h</span>
                            {ot > 0 && <span className="text-[10px] font-medium text-violet-600">+{ot.toFixed(1)} OT</span>}
                          </div>
                        </td>
                        <td className="px-4 py-3">
                          {stale ? (
                            <span className="inline-flex items-center gap-1.5 rounded-md bg-amber-50 border border-amber-200 px-2 py-0.5 text-[11px] font-semibold text-amber-700 w-fit">
                              Unclosed (Pending Auto Clock-Out)
                            </span>
                          ) : liveActive ? (
                            s.presenceStatus === "idle" ? (
                              <div className="flex flex-col gap-1">
                                <span className="inline-flex items-center gap-1.5 rounded-md bg-red-50 border border-red-200 px-2 py-0.5 text-[11px] font-bold text-red-700 w-fit">
                                  <span className="h-2 w-2 rounded-full bg-red-600 animate-ping" />
                                  Idle (Missed 2h Check)
                                </span>
                                <span className="text-[10px] text-zinc-500 font-mono">
                                  Last check: {time(s.lastActiveCheckAt || s.loginTime)}
                                </span>
                              </div>
                            ) : (
                              <div className="flex flex-col gap-1">
                                <span className="inline-flex items-center gap-1.5 rounded-md bg-emerald-50 border border-emerald-200 px-2 py-0.5 text-[11px] font-semibold text-emerald-700 w-fit">
                                  <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 animate-pulse" />
                                  Active (2h Verified)
                                </span>
                                {s.currentTaskTitle ? (
                                  <div className="max-w-[240px]" title={s.currentTaskTitle + (s.currentTaskNote ? ` — ${s.currentTaskNote}` : "")}>
                                    <p className="truncate text-xs font-medium text-zinc-900">📌 {s.currentTaskTitle}</p>
                                    {s.currentTaskNote && (
                                      <p className="truncate text-[10px] text-zinc-500 italic">&ldquo;{s.currentTaskNote}&rdquo;</p>
                                    )}
                                  </div>
                                ) : (
                                  <span className="text-[10px] text-zinc-400 font-mono">Verified at {time(s.lastActiveCheckAt || s.loginTime)}</span>
                                )}
                              </div>
                            )
                          ) : (
                            <div className="text-xs text-zinc-400">
                              {s.checkIns && s.checkIns.length > 0 ? (
                                <span title={`${s.checkIns.length} check-ins logged`}>
                                  ✓ {s.checkIns.length} check-in{s.checkIns.length > 1 ? "s" : ""}
                                </span>
                              ) : (
                                <span>{s.autoClockedOut ? "Auto Clocked Out" : "Completed"}</span>
                              )}
                            </div>
                          )}
                        </td>
                        <td className="px-4 py-3">
                          <div className="flex flex-wrap gap-1">
                            {stale ? (
                              <span className="inline-flex items-center gap-1 rounded-full bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-700">
                                Pending Auto Clock-Out
                              </span>
                            ) : liveActive ? (
                              s.presenceStatus === "idle" ? (
                                <span className="inline-flex items-center gap-1 rounded-full bg-red-50 px-2 py-0.5 text-[11px] font-medium text-red-700">
                                  <span className="h-1.5 w-1.5 rounded-full bg-red-600" /> Idle
                                </span>
                              ) : (
                                <span className="inline-flex items-center gap-1 rounded-full bg-emerald-50 px-2 py-0.5 text-[11px] font-medium text-emerald-700">
                                  <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-500" /> Active
                                </span>
                              )
                            ) : (
                              <span className="rounded-full bg-zinc-100 px-2 py-0.5 text-[11px] font-medium text-zinc-600">
                                {s.autoClockedOut ? "Auto-closed" : "Completed"}
                              </span>
                            )}
                            {late && <span className="rounded-full bg-amber-50 px-2 py-0.5 text-[11px] font-medium text-amber-700">{s.attendanceStatus === "very-late" ? "Very late" : "Late"}</span>}
                          </div>
                        </td>
                        <td className="px-4 py-3 text-end">
                          {s.workerId && !isStaffShiftRole(s.staffRole) ? (
                            <button
                              type="button"
                              onClick={() => {
                                const matchedWorker = workers.find((w) => w.id === s.workerId);
                                setManualSessionTarget({
                                  worker: matchedWorker ?? {
                                    id: s.workerId!,
                                    firstName: s.workerName || "Worker",
                                    lastName: "",
                                    email: s.workerEmail,
                                    department: s.department,
                                    role: s.role,
                                  },
                                  existing: {
                                    id: s.id,
                                    date: s.date,
                                    loginTime: s.loginTime,
                                    startTime: s.startTime,
                                    logoutTime: s.logoutTime,
                                    endTime: (s as { endTime?: Timestamp | null }).endTime,
                                    overtimeMinutes: s.overtimeMinutes,
                                    shiftNote: s.shiftNote,
                                    isActive: s.isActive,
                                  },
                                });
                              }}
                              className={`rounded-lg border px-2.5 py-1 text-[11px] font-semibold cursor-pointer transition-colors ${
                                stale || liveActive
                                  ? "border-amber-200 bg-amber-50 text-amber-700 hover:bg-amber-100"
                                  : "border-zinc-200 bg-white text-zinc-700 hover:bg-zinc-900 hover:text-white"
                              }`}
                            >
                              {stale || liveActive ? "Fix & Close" : "Edit"}
                            </button>
                          ) : (
                            <span className="text-[11px] text-zinc-400">—</span>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <div className="flex items-center justify-between border-t border-zinc-100 bg-zinc-50 px-4 py-2.5 text-xs text-zinc-500">
              <span>
                Showing {pageItems.length} of {filtered.length}
              </span>
              {pageItems.length < filtered.length && (
                <button
                  type="button"
                  onClick={() => setPagedState({ key: filterKey, count: effectivePage + 1 })}
                  className="font-semibold text-red-600 hover:text-red-700 cursor-pointer"
                >
                  Load {Math.min(PAGE_SIZE, filtered.length - pageItems.length)} more
                </button>
              )}
            </div>
          </>
        ) : (
          <div className="divide-y divide-zinc-100">
            {totalsByWorker.map(([id, t], i) => (
              <div key={id} className="flex flex-wrap items-center gap-4 px-5 py-3.5 transition-colors hover:bg-zinc-50">
                <span className="w-6 text-right text-xs font-semibold text-zinc-400">{i + 1}</span>
                <div className="min-w-[180px] flex-1">
                  <div className="flex items-center gap-1.5">
                    <p className="font-medium text-zinc-900">{t.name}</p>
                    {isStaffShiftRole(t.staffRole) && (
                      <span
                        className={`rounded-md border px-1.5 py-0.5 text-[10px] font-bold ${
                          t.staffRole === "hr_admin"
                            ? "border-emerald-200 bg-emerald-50 text-emerald-700"
                            : "border-sky-200 bg-sky-50 text-sky-700"
                        }`}
                      >
                        {getStaffRoleBadgeLabel(t.staffRole)}
                      </span>
                    )}
                  </div>
                  <p className="text-[11px] text-zinc-500">{[formatRole(t.role), t.dept].filter(Boolean).join(" · ")}</p>
                </div>
                <div className="flex min-w-[200px] flex-1 items-center gap-3">
                  <div className="h-2 flex-1 overflow-hidden rounded-full bg-zinc-100">
                    <div className="h-full rounded-full bg-red-500" style={{ width: `${(t.hours / maxWorkerHours) * 100}%` }} />
                  </div>
                  <span className="w-16 text-right text-sm font-semibold tabular-nums text-zinc-900">{t.hours.toFixed(1)}h</span>
                </div>
                <div className="flex gap-4 text-center text-xs">
                  <div>
                    <p className="font-semibold text-zinc-900">{t.sessions}</p>
                    <p className="text-[10px] text-zinc-400">sessions</p>
                  </div>
                  <div>
                    <p className={`font-semibold ${t.late ? "text-amber-600" : "text-zinc-400"}`}>{t.late}</p>
                    <p className="text-[10px] text-zinc-400">late</p>
                  </div>
                  <div>
                    <p className={`font-semibold ${t.ot ? "text-violet-600" : "text-zinc-400"}`}>{t.ot.toFixed(1)}h</p>
                    <p className="text-[10px] text-zinc-400">OT</p>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Worker picker before Manual Shift Log */}
      {manualPickerOpen && (
        <ModalPortal onClose={() => setManualPickerOpen(false)}>
          <div
            className="fixed inset-0 z-[130] bg-zinc-950/55 backdrop-blur-xs flex items-center justify-center p-4 animate-fade-in"
            onClick={() => setManualPickerOpen(false)}
          >
            <div
              className="ui-card w-full max-w-sm rounded-2xl bg-white p-5 shadow-2xl space-y-4 animate-scale-in"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-start justify-between">
                <div>
                  <h3 className="text-base font-bold text-zinc-950">Log Manual Shift</h3>
                  <p className="text-xs text-zinc-500">Select the team member to record or edit attendance for.</p>
                </div>
                <button
                  type="button"
                  onClick={() => setManualPickerOpen(false)}
                  className="w-7 h-7 rounded-lg bg-zinc-100 hover:bg-zinc-900 hover:text-white text-sm font-bold flex items-center justify-center cursor-pointer"
                >
                  &times;
                </button>
              </div>
              <div>
                <label className="block text-[11px] font-semibold text-zinc-700 mb-1">Worker</label>
                <select
                  value={manualPickerWorkerId}
                  onChange={(e) => setManualPickerWorkerId(e.target.value)}
                  className="w-full rounded-xl border border-zinc-200 bg-white px-3 py-2 text-xs text-zinc-900"
                >
                  {workers
                    .filter((w) => !w.status || w.status === "approved")
                    .map((w) => (
                      <option key={w.id} value={w.id}>
                        {w.firstName} {w.lastName}
                      </option>
                    ))}
                </select>
              </div>
              <div className="flex justify-end gap-2 pt-2 border-t border-zinc-100">
                <button
                  type="button"
                  onClick={() => setManualPickerOpen(false)}
                  className="rounded-xl border border-zinc-200 px-3.5 py-2 text-xs font-semibold text-zinc-700 hover:bg-zinc-50 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={!manualPickerWorkerId}
                  onClick={() => {
                    const picked = workers.find((w) => w.id === manualPickerWorkerId);
                    setManualPickerOpen(false);
                    if (picked) {
                      setManualSessionTarget({ worker: picked, existing: null });
                    }
                  }}
                  className="rounded-xl bg-zinc-900 px-4 py-2 text-xs font-semibold text-white hover:bg-red-600 cursor-pointer disabled:opacity-50"
                >
                  Continue →
                </button>
              </div>
            </div>
          </div>
        </ModalPortal>
      )}

      {manualSessionTarget && (
        <ManualSessionModal
          worker={manualSessionTarget.worker}
          existingSession={manualSessionTarget.existing}
          defaultDate={dateTo || dateFrom || todayCairo}
          settings={hrSettings}
          adminEmail={auth.currentUser?.email || "admin"}
          onClose={() => setManualSessionTarget(null)}
        />
      )}
    </div>
  );
}
