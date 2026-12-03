"use client";

import { useEffect, useRef, useState } from "react";
import { useHrLang } from "@/lib/admin/hrI18n";
import type { Worker360Tab } from "@/components/admin/hr/Worker360Drawer";

export interface WorkerCardMetrics {
  openTasks: number;
  doneTasks: number;
  leaveBalanceDays: number | null;
  leavePhase: "probation" | "year1" | "year2plus" | null;
  permsUsedCount: number;
  permsMaxCount: number;
  permsUsedMinutes: number;
}

export interface WorkerRosterCardProps<W extends {
  id: string;
  firstName: string;
  lastName: string;
  email?: string;
  phone?: string;
  role: string;
  status: string;
  department?: string;
  skills?: string[];
  hourlyRate?: number;
  hireDate?: string;
}> {
  worker: W;
  selected: boolean;
  liveOnline: boolean;
  presenceStatus?: "active" | "idle" | "offline";
  liveTaskTitle?: string;
  metrics: WorkerCardMetrics;
  deleting?: boolean;
  bulkBusy?: boolean;
  onToggleSelect: () => void;
  onOpen360: (tab?: Worker360Tab) => void;
  onAssignTask: () => void;
  onApprovePending: () => void;
  onRejectPending: () => void;
  onGrantExcuse: () => void;
  onLogManualShift: () => void;
  onDelete: () => void;
}

const STATUS_BADGE: Record<string, string> = {
  approved: "bg-emerald-50 text-emerald-700 border-emerald-200",
  pending: "bg-amber-50 text-amber-800 border-amber-200",
  rejected: "bg-red-50 text-red-700 border-red-200",
  inactive: "bg-zinc-100 text-zinc-600 border-zinc-300",
};

function fmtRole(role?: string) {
  if (!role) return "Operator";
  return role
    .split("-")
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(" ");
}

function fmtDept(dept?: string) {
  if (!dept) return "General";
  return dept.charAt(0).toUpperCase() + dept.slice(1);
}

function waDigits(phone?: string) {
  return phone ? phone.replace(/[^0-9]/g, "") : "";
}

export default function WorkerRosterCard<W extends {
  id: string;
  firstName: string;
  lastName: string;
  email?: string;
  phone?: string;
  role: string;
  status: string;
  department?: string;
  skills?: string[];
  hourlyRate?: number;
  hireDate?: string;
}>({
  worker,
  selected,
  liveOnline,
  presenceStatus,
  liveTaskTitle,
  metrics,
  deleting,
  bulkBusy,
  onToggleSelect,
  onOpen360,
  onAssignTask,
  onApprovePending,
  onRejectPending,
  onGrantExcuse,
  onLogManualShift,
  onDelete,
}: WorkerRosterCardProps<W>) {
  const { t } = useHrLang();
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenuOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [menuOpen]);

  const fullName = `${worker.firstName} ${worker.lastName}`.trim() || worker.email || "Worker";
  const initials = `${worker.firstName?.[0] ?? ""}${worker.lastName?.[0] ?? ""}`.toUpperCase() || "?";
  const permPct = Math.min(100, metrics.permsMaxCount > 0 ? Math.round((metrics.permsUsedCount / metrics.permsMaxCount) * 100) : 0);
  const permTone =
    metrics.permsUsedCount >= metrics.permsMaxCount
      ? "bg-red-500"
      : metrics.permsUsedCount >= metrics.permsMaxCount - 1
        ? "bg-amber-500"
        : "bg-sky-500";
  const wa = waDigits(worker.phone);

  return (
    <article
      className={`ui-card ui-card-hover relative flex flex-col p-4 transition-all ${
        selected ? "ring-2 ring-red-500/40" : ""
      } ${worker.status === "inactive" ? "opacity-75 bg-zinc-50/70" : ""}`}
    >
      {/* Zone 1: Identity & Live State */}
      <div className="flex items-start gap-2.5">
        <input
          type="checkbox"
          className="mft-check mt-1"
          checked={selected}
          onChange={onToggleSelect}
          aria-label={`Select ${fullName}`}
        />
        <button
          type="button"
          onClick={() => onOpen360("overview")}
          className="flex min-w-0 flex-1 items-start gap-3 text-start cursor-pointer group"
        >
          <span className="relative flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-zinc-800 to-zinc-950 text-xs font-bold text-white">
            {initials}
            <span
              className={`absolute -bottom-0.5 -right-0.5 h-3 w-3 rounded-full ring-2 ring-white ${
                liveOnline
                  ? presenceStatus === "idle"
                    ? "bg-red-600 animate-ping"
                    : "bg-emerald-500"
                  : "bg-zinc-300"
              }`}
            />
          </span>
          <span className="min-w-0 flex-1">
            <span className="block truncate font-bold text-sm text-zinc-950 group-hover:text-red-600 transition-colors">
              {fullName}
            </span>
            <span className="block truncate text-[11px] text-zinc-500">
              {fmtRole(worker.role)} · {fmtDept(worker.department)}
            </span>
            {liveOnline && (
              <span
                className={`block truncate text-[10.5px] font-semibold mt-0.5 ${
                  presenceStatus === "idle" ? "text-red-600" : "text-emerald-600"
                }`}
              >
                {presenceStatus === "idle"
                  ? t("⚠️ خامل (فقد تأكيد الحضور)", "⚠️ Idle (Missed check)")
                  : liveTaskTitle
                    ? `📌 ${liveTaskTitle}`
                    : t("● متصل بالوردية", "● Active on shift")}
              </span>
            )}
          </span>
        </button>
        <span
          className={`shrink-0 rounded-full border px-2 py-0.5 text-[10px] font-semibold capitalize ${
            STATUS_BADGE[worker.status] ?? STATUS_BADGE.pending
          }`}
        >
          {worker.status}
        </span>
      </div>

      {/* Zone 2: 2x2 Unified Operations & HR Telemetry */}
      <div className="mt-3.5 grid grid-cols-2 gap-2 text-xs">
        <button
          type="button"
          onClick={() => onOpen360("tasks")}
          className="rounded-xl bg-zinc-50/90 border border-zinc-100 px-2.5 py-2 text-start hover:border-zinc-300 cursor-pointer transition-colors"
        >
          <span className="block text-[10px] font-medium text-zinc-400">{t("المهام", "Tasks")}</span>
          <span className="font-code font-bold text-zinc-900">
            {metrics.openTasks} {t("مفتوحة", "open")}
          </span>
          <span className="ms-1 text-[10px] text-emerald-600 font-semibold">· {metrics.doneTasks}✓</span>
        </button>

        <button
          type="button"
          onClick={() => onOpen360("contract")}
          className="rounded-xl bg-zinc-50/90 border border-zinc-100 px-2.5 py-2 text-start hover:border-zinc-300 cursor-pointer transition-colors"
        >
          <span className="block text-[10px] font-medium text-zinc-400">{t("رصيد الإجازات", "Leave Balance")}</span>
          {!worker.hireDate ? (
            <span className="text-[11px] font-semibold text-amber-600">
              ⚠ {t("حدد التعيين", "Set join date")}
            </span>
          ) : metrics.leavePhase === "probation" ? (
            <span className="text-[11px] font-semibold text-amber-700">{t("فترة اختبار", "Probation")}</span>
          ) : (
            <span className="font-code font-bold text-emerald-700">
              {metrics.leaveBalanceDays ?? 0}d <span className="text-[10px] font-normal text-zinc-400">{t("متاح", "avail")}</span>
            </span>
          )}
        </button>

        <button
          type="button"
          onClick={() => onOpen360("contract")}
          className="rounded-xl bg-zinc-50/90 border border-zinc-100 px-2.5 py-2 text-start hover:border-zinc-300 cursor-pointer transition-colors"
        >
          <div className="flex items-center justify-between text-[10px] text-zinc-400 mb-1">
            <span>{t("الأذونات", "Quotas")}</span>
            <span className="font-code font-semibold text-zinc-700">
              {metrics.permsUsedCount}/{metrics.permsMaxCount}
            </span>
          </div>
          <div className="h-1.5 w-full rounded-full bg-zinc-200 overflow-hidden">
            <div className={`h-full ${permTone} rounded-full`} style={{ width: `${permPct}%` }} />
          </div>
        </button>

        <button
          type="button"
          onClick={() => onOpen360("payroll")}
          className="rounded-xl bg-zinc-50/90 border border-zinc-100 px-2.5 py-2 text-start hover:border-zinc-300 cursor-pointer transition-colors"
        >
          <span className="block text-[10px] font-medium text-zinc-400">{t("أجر الساعة", "Rate")}</span>
          <span className="font-code font-bold text-zinc-900">EGP {worker.hourlyRate ?? 31.25}/h</span>
        </button>
      </div>

      {/* Compact Skills Row */}
      {worker.skills && worker.skills.length > 0 && (
        <div className="mt-2.5 flex flex-wrap gap-1">
          {worker.skills.slice(0, 3).map((s, i) => (
            <span key={i} className="rounded-full bg-zinc-100 px-2 py-0.5 text-[10px] font-medium text-zinc-600">
              {s}
            </span>
          ))}
          {worker.skills.length > 3 && <span className="text-[10px] text-zinc-400">+{worker.skills.length - 3}</span>}
        </div>
      )}

      {/* Zone 3: Primary Action + Compact Overflow Menu */}
      <div className="mt-auto pt-3 mt-3 border-t border-zinc-100 flex items-center gap-1.5">
        {worker.status === "pending" ? (
          <>
            <button
              type="button"
              disabled={bulkBusy}
              onClick={onApprovePending}
              className="flex-1 rounded-xl bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700 cursor-pointer transition-colors"
            >
              {t("اعتماد وتحديد التعيين", "Approve & Onboard")}
            </button>
            <button
              type="button"
              disabled={bulkBusy}
              onClick={onRejectPending}
              className="rounded-xl px-2.5 py-1.5 text-xs font-semibold text-red-600 hover:bg-red-50 cursor-pointer"
            >
              {t("رفض", "Reject")}
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              onClick={() => onOpen360("overview")}
              className="flex-1 rounded-xl bg-zinc-900 px-3 py-1.5 text-xs font-semibold text-white hover:bg-red-600 cursor-pointer transition-colors"
            >
              {t("ملف الموظف 360°", "Open 360°")}
            </button>
            <button
              type="button"
              onClick={onAssignTask}
              className="rounded-xl border border-zinc-200 bg-zinc-50 px-2.5 py-1.5 text-xs font-semibold text-zinc-800 hover:bg-zinc-100 cursor-pointer"
              title={t("إسناد مهمة", "Assign task")}
            >
              + {t("مهمة", "Task")}
            </button>
          </>
        )}

        {wa && (
          <a
            href={`https://wa.me/${wa}`}
            target="_blank"
            rel="noreferrer"
            title="WhatsApp"
            className="rounded-xl border border-zinc-200 bg-white p-1.5 text-zinc-500 hover:bg-emerald-50 hover:text-emerald-600"
          >
            <svg className="h-4 w-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}>
              <path
                strokeLinecap="round"
                strokeLinejoin="round"
                d="M8 12h.01M12 12h.01M16 12h.01M21 12c0 4.418-4.03 8-9 8a9.863 9.863 0 01-4.255-.949L3 20l1.395-3.72C3.512 15.042 3 13.574 3 12c0-4.418 4.03-8 9-8s9 3.582 9 8z"
              />
            </svg>
          </a>
        )}

        <div className="relative" ref={menuRef}>
          <button
            type="button"
            aria-label="More actions"
            aria-expanded={menuOpen}
            onClick={() => setMenuOpen((v) => !v)}
            className="rounded-xl border border-zinc-200 bg-white px-2 py-1.5 text-xs font-bold text-zinc-600 hover:bg-zinc-100 cursor-pointer"
          >
            •••
          </button>
          {menuOpen && (
            <div className="absolute end-0 bottom-full z-40 mb-1.5 w-48 rounded-xl border border-zinc-200 bg-white py-1 shadow-xl text-xs">
              <button
                type="button"
                onClick={() => {
                  setMenuOpen(false);
                  onOpen360("overview");
                }}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-start font-medium text-zinc-700 hover:bg-zinc-50 cursor-pointer"
              >
                ✏️ {t("تعديل البيانات والوظيفة", "Edit Info & Role")}
              </button>
              <button
                type="button"
                onClick={() => {
                  setMenuOpen(false);
                  onOpen360("contract");
                }}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-start font-medium text-zinc-700 hover:bg-zinc-50 cursor-pointer"
              >
                🗓️ {t("تاريخ التعيين والراتب", "Contract & Leave")}
              </button>
              <button
                type="button"
                onClick={() => {
                  setMenuOpen(false);
                  onGrantExcuse();
                }}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-start font-medium text-zinc-700 hover:bg-zinc-50 cursor-pointer"
              >
                🌴 {t("منح إجازة / عذر / OT", "Grant Leave / Excuse")}
              </button>
              <button
                type="button"
                onClick={() => {
                  setMenuOpen(false);
                  onLogManualShift();
                }}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-start font-medium text-zinc-700 hover:bg-zinc-50 cursor-pointer"
              >
                ⏱️ {t("تسجيل حضور يدوي", "Log Manual Shift")}
              </button>
              <div className="my-1 border-t border-zinc-100" />
              <button
                type="button"
                disabled={deleting}
                onClick={() => {
                  setMenuOpen(false);
                  onDelete();
                }}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-start font-semibold text-red-600 hover:bg-red-50 cursor-pointer disabled:opacity-40"
              >
                🗑️ {t("حذف نهائي", "Delete permanently")}
              </button>
            </div>
          )}
        </div>
      </div>
    </article>
  );
}
