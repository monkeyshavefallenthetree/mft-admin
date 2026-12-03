"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { DEPARTMENTS } from "@/lib/admin/constants";
import { cairoYmd, formatCairoTime } from "@/lib/admin/cairoTime";
import { sessionHours } from "@/lib/admin/workTime";
import {
  formatDepartment,
  formatEmploymentType,
  sessionDateYmd,
  type HolidayItem,
  type HrSettings,
  type PayrollAdjustment,
  type PayrollComputed,
} from "@/lib/admin/hrReports";
import { saveWorkerProfileDetails, type ApprovedRequestRow } from "@/lib/admin/hrSettings";
import { logActivity } from "@/lib/admin/activity";
import { confirmDialog, toast } from "@/lib/admin/feedback";
import { useHrLang } from "@/lib/admin/hrI18n";
import ModalPortal from "@/components/admin/ui/ModalPortal";
import WorkerLeaveProfileCard from "@/components/admin/hr/WorkerLeaveProfileCard";
import ManualSessionModal, { type ManualSessionTarget } from "@/components/admin/hr/ManualSessionModal";
import HrExcuseModal, { type ExcuseModalKind } from "@/components/admin/hr/HrExcuseModal";
import type { AdjustmentKind } from "@/components/admin/hr/HrAdjustmentModal";
import type { Worker, WorkSession } from "@/lib/admin/hrPageTypes";
import { EMPLOYMENT_OPTIONS, workerName } from "@/components/admin/hr/hrPageUtils";

export type Worker360Tab = "overview" | "contract" | "attendance" | "payroll" | "tasks";

export interface Worker360TaskItem {
  id: string;
  title: string;
  status: string;
  priority?: string;
  projectName?: string;
  dueDate?: unknown;
}

interface Props {
  worker: Worker;
  initialTab?: Worker360Tab;
  isLiveOnline?: boolean;
  presenceStatus?: "active" | "idle" | "offline";
  currentTaskTitle?: string | null;
  currentTaskNote?: string | null;
  settings: HrSettings;
  holidays?: HolidayItem[];
  approvedRequests?: ApprovedRequestRow[];
  sessions?: WorkSession[];
  tasks?: Worker360TaskItem[];
  adjustments?: PayrollAdjustment[];
  payroll?: PayrollComputed | null;
  adminEmail: string;
  onClose: () => void;
  onOpenPayslip?: (w: Worker) => void;
  onOpenAdjustment?: (w: Worker, kind: AdjustmentKind) => void;
  onAssignTask?: (w: Worker) => void;
  onEditTask?: (taskId: string) => void;
  onDeleteWorker?: (w: Worker) => void;
}

function cleanPhone(phone?: string): string {
  return phone ? phone.replace(/[^0-9]/g, "") : "";
}

function formatDue(d: unknown): string {
  if (!d) return "—";
  if (typeof (d as { toDate?: () => Date }).toDate === "function") {
    return (d as { toDate: () => Date }).toDate().toLocaleDateString();
  }
  if (d instanceof Date) return d.toLocaleDateString();
  if (typeof d === "string") return d.slice(0, 10);
  return "—";
}

export default function Worker360Drawer({
  worker,
  initialTab = "overview",
  isLiveOnline = false,
  presenceStatus,
  currentTaskTitle,
  currentTaskNote,
  settings,
  holidays = [],
  approvedRequests = [],
  sessions = [],
  tasks = [],
  adjustments = [],
  payroll = null,
  adminEmail,
  onClose,
  onOpenPayslip,
  onOpenAdjustment,
  onAssignTask,
  onEditTask,
  onDeleteWorker,
}: Props) {
  const { dir, t } = useHrLang();
  const [tab, setTab] = useState<Worker360Tab>(initialTab);
  const [editingInfo, setEditingInfo] = useState(false);
  const [savingInfo, setSavingInfo] = useState(false);

  const [firstName, setFirstName] = useState(worker.firstName ?? "");
  const [lastName, setLastName] = useState(worker.lastName ?? "");
  const [phone, setPhone] = useState(worker.phone ?? "");
  const [role, setRole] = useState(worker.role ?? "member");
  const [department, setDepartment] = useState(worker.department ?? "general");
  const [employmentType, setEmploymentType] = useState(worker.employmentType ?? "full-time");
  const [expectedHours, setExpectedHours] = useState(worker.expectedHours ?? settings.standardHours ?? 8);
  const [government, setGovernment] = useState(worker.government ?? "");
  const [city, setCity] = useState(worker.city ?? "");
  const [portfolioLink, setPortfolioLink] = useState(worker.portfolioLink ?? "");
  const [skillsText, setSkillsText] = useState(Array.isArray(worker.skills) ? worker.skills.join(", ") : "");

  const [manualSessionTarget, setManualSessionTarget] = useState<ManualSessionTarget | null | "new">(null);
  const [excuseOpen, setExcuseOpen] = useState<{ kind: ExcuseModalKind } | null>(null);
  const [liveNowMs, setLiveNowMs] = useState(() => Date.now());

  useEffect(() => {
    const id = window.setInterval(() => setLiveNowMs(Date.now()), 30_000);
    return () => window.clearInterval(id);
  }, []);

  const approvedOtByDate = useMemo(() => {
    const map = new Map<string, number>();
    for (const r of approvedRequests) {
      if (r.workerId !== worker.id || r.type !== "overtime" || !r.exceptionDate) continue;
      const mins = Number(r.lateMinutes ?? r.overtimeMinutes ?? 0) || 0;
      if (mins > 0) map.set(r.exceptionDate, (map.get(r.exceptionDate) ?? 0) + mins);
    }
    return map;
  }, [approvedRequests, worker.id]);

  const workerSessions = useMemo(
    () =>
      sessions
        .filter((s) => s.workerId === worker.id)
        .sort((a, b) => (sessionDateYmd(b) || "").localeCompare(sessionDateYmd(a) || ""))
        .slice(0, 30),
    [sessions, worker.id],
  );

  const workerAdjs = useMemo(
    () => adjustments.filter((a) => a.workerId === worker.id && a.status !== "cancelled"),
    [adjustments, worker.id],
  );

  const handleSaveProfileInfo = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!firstName.trim()) {
      toast.warning(t("الاسم الأول مطلوب", "First name is required"));
      return;
    }
    setSavingInfo(true);
    try {
      const parsedSkills = skillsText
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      await saveWorkerProfileDetails(worker.id, {
        firstName: firstName.trim(),
        lastName: lastName.trim(),
        phone: phone.trim(),
        role: role.trim() || "member",
        department: department.trim() || "general",
        employmentType,
        expectedHours: expectedHours > 0 ? expectedHours : 8,
        government: government.trim(),
        city: city.trim(),
        portfolioLink: portfolioLink.trim(),
        skills: parsedSkills,
      });
      void logActivity({
        action: "updated",
        entity: "worker",
        entityId: worker.id,
        label: `Updated worker profile details for ${firstName.trim()} ${lastName.trim()} (${department}, ${role})`,
      });
      toast.success(t("تم تحديث بيانات الموظف بنجاح ✓", "Worker profile details updated ✓"));
      setEditingInfo(false);
    } catch (err) {
      toast.error(t("تعذر تحديث البيانات", "Failed to update profile"), {
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setSavingInfo(false);
    }
  };

  const handleToggleInactive = async () => {
    const isInactive = worker.status === "inactive";
    const nextStatus = isInactive ? "approved" : "inactive";
    const fullName = workerName(worker);
    const ok = await confirmDialog({
      title: isInactive
        ? t(`إعادة تفعيل ${fullName}؟`, `Reactivate ${fullName}?`)
        : t(`تعطيل / أرشفة ${fullName} مؤقتًا؟`, `Mark ${fullName} as Inactive / Offboarded?`),
      message: isInactive
        ? t(
            "سيعود الموظف لقائمة الحضور النشطة والرواتب اعتباراً من اليوم.",
            "Worker will rejoin active attendance tracking and payroll lists.",
          )
        : t(
            "سيتم إخفاء الموظف من جدول الحضور اليومي وخصومات الغياب القادمة مع الحفاظ الكامل على سجل الرواتب والمهام التاريخي.",
            "Excludes worker from future attendance & absence penalties while preserving all historical sessions, tasks, and payroll records.",
          ),
      confirmLabel: isInactive ? t("إعادة التفعيل", "Reactivate") : t("تعيين كغير نشط", "Mark Inactive"),
      tone: isInactive ? "default" : "danger",
    });
    if (!ok) return;
    try {
      await saveWorkerProfileDetails(worker.id, { status: nextStatus });
      void logActivity({
        action: "updated",
        entity: "worker",
        entityId: worker.id,
        label: `${isInactive ? "Reactivated" : "Deactivated"} worker ${fullName}`,
      });
      toast.success(
        isInactive
          ? t(`تم إعادة تفعيل ${fullName}`, `${fullName} reactivated`)
          : t(`تم نقل ${fullName} إلى غير نشط`, `${fullName} marked inactive`),
      );
      onClose();
    } catch (err) {
      toast.error(t("فشل تغيير الحالة", "Failed to update status"), {
        description: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const effPresence = presenceStatus ?? worker.presenceStatus;
  const effTaskTitle = currentTaskTitle ?? worker.currentTaskTitle;
  const effTaskNote = currentTaskNote ?? worker.currentTaskNote;
  const stdHours = settings.standardHours || 8;
  const waPhone = cleanPhone(worker.phone);

  const tabs: Array<{ id: Worker360Tab; ar: string; en: string; count?: number }> = [
    { id: "overview", ar: "البيانات والتعديل", en: "Overview & Edit" },
    { id: "contract", ar: "التعيين والإجازات", en: "Contract & Leave" },
    { id: "attendance", ar: "الحضور والشيفتات", en: "Attendance", count: workerSessions.length },
    { id: "payroll", ar: "الراتب والجزاءات", en: "Payroll", count: workerAdjs.length },
    { id: "tasks", ar: "المهام", en: "Tasks", count: tasks.length },
  ];

  return (
    <ModalPortal onClose={onClose}>
      <div
        dir={dir}
        className="fixed inset-0 z-[120] bg-zinc-950/60 backdrop-blur-sm flex items-center justify-end animate-fade-in"
        onClick={onClose}
      >
        <div
          dir={dir}
          role="dialog"
          aria-modal="true"
          aria-labelledby="worker-360-drawer-title"
          className="h-full w-full max-w-2xl bg-white dark:bg-zinc-950 border-s border-zinc-200 dark:border-zinc-800 shadow-2xl flex flex-col text-zinc-950 dark:text-zinc-100"
          onClick={(e) => e.stopPropagation()}
        >
          {/* Drawer Header */}
          <div className="p-4 sm:p-5 border-b border-zinc-200 dark:border-zinc-800 bg-zinc-50/90 dark:bg-zinc-900/90 space-y-3">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-3 min-w-0">
                <div className="relative flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-gradient-to-br from-red-500 to-rose-700 text-white text-base font-bold shadow-xs">
                  {worker.firstName?.[0]}
                  {worker.lastName?.[0]}
                  <span
                    className={`absolute -bottom-0.5 -right-0.5 h-3.5 w-3.5 rounded-full ring-2 ring-white dark:ring-zinc-900 ${
                      isLiveOnline
                        ? effPresence === "idle"
                          ? "bg-red-500 animate-ping"
                          : "bg-emerald-500"
                        : "bg-zinc-300"
                    }`}
                  />
                </div>
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <h3 id="worker-360-drawer-title" className="truncate text-lg font-bold tracking-tight">
                      {workerName(worker)}
                    </h3>
                    <span
                      className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold uppercase ${
                        worker.status === "approved"
                          ? "border-emerald-200 bg-emerald-50 text-emerald-700"
                          : worker.status === "inactive"
                            ? "border-zinc-300 bg-zinc-100 text-zinc-600"
                            : "border-amber-200 bg-amber-50 text-amber-800"
                      }`}
                    >
                      {worker.status}
                    </span>
                  </div>
                  <p className="truncate text-xs text-zinc-500 dark:text-zinc-400">
                    {formatDepartment(worker.department)} · {worker.role} · {worker.email || "—"}
                  </p>
                  {isLiveOnline && (
                    <p className={`mt-0.5 text-[11px] font-semibold ${effPresence === "idle" ? "text-red-600" : "text-emerald-700"}`}>
                      {effPresence === "idle"
                        ? t("⚠️ خامل — لم يؤكد التواجد", "⚠️ Station Idle (Missed check)")
                        : effTaskTitle
                          ? `📌 ${effTaskTitle}`
                          : t("● متصل على الوردية", "● Online on active shift")}
                      {effTaskNote ? ` — "${effTaskNote}"` : ""}
                    </p>
                  )}
                </div>
              </div>

              <button
                type="button"
                aria-label="Close"
                onClick={onClose}
                className="h-8 w-8 shrink-0 rounded-lg flex items-center justify-center text-zinc-400 hover:text-zinc-800 hover:bg-zinc-200/70 dark:hover:bg-zinc-800 cursor-pointer"
              >
                &times;
              </button>
            </div>

            {/* Quick Action Strip */}
            <div className="flex flex-wrap items-center gap-1.5">
              {waPhone && (
                <a
                  href={`https://wa.me/${waPhone}`}
                  target="_blank"
                  rel="noreferrer"
                  className="px-2.5 py-1 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-700 text-[11px] font-semibold hover:bg-emerald-100"
                >
                  💬 WhatsApp
                </a>
              )}
              {worker.phone && (
                <a
                  href={`tel:${worker.phone}`}
                  className="px-2.5 py-1 rounded-lg bg-white border border-zinc-200 text-zinc-700 text-[11px] font-semibold hover:bg-zinc-50"
                >
                  📞 {t("اتصال", "Call")}
                </a>
              )}
              {onAssignTask && (
                <button
                  type="button"
                  onClick={() => onAssignTask(worker)}
                  className="px-2.5 py-1 rounded-lg bg-zinc-900 text-white text-[11px] font-semibold hover:bg-red-600 cursor-pointer transition-colors"
                >
                  + {t("إسناد مهمة", "Assign Task")}
                </button>
              )}
              {onOpenPayslip && (
                <button
                  type="button"
                  onClick={() => {
                    onClose();
                    onOpenPayslip(worker);
                  }}
                  className="px-2.5 py-1 rounded-lg bg-emerald-600 text-white text-[11px] font-semibold hover:bg-emerald-700 cursor-pointer transition-colors"
                >
                  📄 {t("كشف الراتب", "Payslip")}
                </button>
              )}
              <button
                type="button"
                onClick={() => setExcuseOpen({ kind: "annual" })}
                className="px-2.5 py-1 rounded-lg bg-amber-50 border border-amber-200 text-amber-800 text-[11px] font-semibold hover:bg-amber-100 cursor-pointer"
              >
                🌴 {t("إجازة / عذر", "Leave / Excuse")}
              </button>
              <button
                type="button"
                onClick={() => setManualSessionTarget("new")}
                className="px-2.5 py-1 rounded-lg bg-indigo-50 border border-indigo-200 text-indigo-800 text-[11px] font-semibold hover:bg-indigo-100 cursor-pointer"
              >
                ⏱️ {t("تسجيل حضور", "Log Shift")}
              </button>
            </div>

            {/* Navigation Tabs */}
            <div role="tablist" className="flex items-center gap-1 overflow-x-auto pt-1">
              {tabs.map((tb) => {
                const active = tab === tb.id;
                return (
                  <button
                    key={tb.id}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => setTab(tb.id)}
                    className={`shrink-0 rounded-lg px-2.5 py-1.5 text-[11.5px] font-semibold transition-colors cursor-pointer flex items-center gap-1.5 ${
                      active
                        ? "bg-zinc-900 text-white dark:bg-white dark:text-zinc-900"
                        : "text-zinc-600 hover:bg-zinc-200/60 dark:text-zinc-300 dark:hover:bg-zinc-800"
                    }`}
                  >
                    <span>{t(tb.ar, tb.en)}</span>
                    {typeof tb.count === "number" && tb.count > 0 && (
                      <span
                        className={`rounded-full px-1.5 py-0.2 font-code text-[9.5px] ${
                          active ? "bg-white/20 text-white dark:bg-zinc-900/20 dark:text-zinc-900" : "bg-zinc-200/80 text-zinc-700 dark:bg-zinc-800 dark:text-zinc-300"
                        }`}
                      >
                        {tb.count}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Drawer Body */}
          <div className="flex-1 overflow-y-auto p-4 sm:p-5 space-y-4 text-xs">
            {/* TAB 1: OVERVIEW & EDIT */}
            {tab === "overview" && (
              <div className="space-y-4">
                <div className="flex items-center justify-between">
                  <h4 className="font-bold text-xs uppercase text-zinc-700 dark:text-zinc-300">
                    {t("البيانات الشخصية والوظيفية", "Identity & Role Info")}
                  </h4>
                  <button
                    type="button"
                    onClick={() => setEditingInfo((v) => !v)}
                    className="px-3 py-1 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-zinc-50 dark:bg-zinc-800 font-semibold text-[11px] hover:border-red-500 cursor-pointer"
                  >
                    {editingInfo ? t("إلغاء التعديل", "Cancel Edit") : t("✏️ تعديل البيانات والوظيفة", "✏️ Edit Info & Role")}
                  </button>
                </div>

                {editingInfo ? (
                  <form onSubmit={handleSaveProfileInfo} className="ui-card p-4 space-y-3">
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                      <label className="block">
                        <span className="font-semibold text-zinc-600">{t("الاسم الأول *", "First Name *")}</span>
                        <input
                          type="text"
                          required
                          value={firstName}
                          onChange={(e) => setFirstName(e.target.value)}
                          className="mt-1 w-full brutal-input px-2.5 py-1.5"
                        />
                      </label>
                      <label className="block">
                        <span className="font-semibold text-zinc-600">{t("الاسم الأخير", "Last Name")}</span>
                        <input
                          type="text"
                          value={lastName}
                          onChange={(e) => setLastName(e.target.value)}
                          className="mt-1 w-full brutal-input px-2.5 py-1.5"
                        />
                      </label>
                      <label className="block">
                        <span className="font-semibold text-zinc-600">{t("القسم", "Department")}</span>
                        <select
                          value={department}
                          onChange={(e) => setDepartment(e.target.value)}
                          className="mt-1 w-full brutal-input px-2.5 py-1.5"
                        >
                          <option value="general">General</option>
                          {DEPARTMENTS.map((d) => (
                            <option key={d.value} value={d.value}>
                              {d.label}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className="block">
                        <span className="font-semibold text-zinc-600">{t("المسمى الوظيفي", "Role / Title")}</span>
                        <input
                          type="text"
                          value={role}
                          onChange={(e) => setRole(e.target.value)}
                          className="mt-1 w-full brutal-input px-2.5 py-1.5"
                        />
                      </label>
                      <label className="block">
                        <span className="font-semibold text-zinc-600">{t("نوع التعاقد", "Employment Type")}</span>
                        <select
                          value={employmentType}
                          onChange={(e) => setEmploymentType(e.target.value)}
                          className="mt-1 w-full brutal-input px-2.5 py-1.5"
                        >
                          {EMPLOYMENT_OPTIONS.map((o) => (
                            <option key={o.value} value={o.value}>
                              {o.en}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className="block">
                        <span className="font-semibold text-zinc-600">{t("ساعات العمل اليومية", "Target Hours / Day")}</span>
                        <input
                          type="number"
                          min={1}
                          max={16}
                          step={0.5}
                          value={expectedHours}
                          onChange={(e) => setExpectedHours(Math.max(1, Number(e.target.value) || 8))}
                          className="mt-1 w-full brutal-input px-2.5 py-1.5 font-code"
                        />
                      </label>
                      <label className="block">
                        <span className="font-semibold text-zinc-600">{t("رقم الهاتف", "Phone")}</span>
                        <input
                          type="text"
                          value={phone}
                          onChange={(e) => setPhone(e.target.value)}
                          className="mt-1 w-full brutal-input px-2.5 py-1.5 font-code"
                        />
                      </label>
                      <label className="block">
                        <span className="font-semibold text-zinc-600">{t("المحافظة / المدينة", "Governorate / City")}</span>
                        <div className="mt-1 flex gap-1.5">
                          <input
                            type="text"
                            placeholder="Gov"
                            value={government}
                            onChange={(e) => setGovernment(e.target.value)}
                            className="w-1/2 brutal-input px-2 py-1.5"
                          />
                          <input
                            type="text"
                            placeholder="City"
                            value={city}
                            onChange={(e) => setCity(e.target.value)}
                            className="w-1/2 brutal-input px-2 py-1.5"
                          />
                        </div>
                      </label>
                    </div>
                    <label className="block">
                      <span className="font-semibold text-zinc-600">{t("رابط البورتفوليو", "Portfolio Link")}</span>
                      <input
                        type="text"
                        value={portfolioLink}
                        onChange={(e) => setPortfolioLink(e.target.value)}
                        className="mt-1 w-full brutal-input px-2.5 py-1.5"
                      />
                    </label>
                    <label className="block">
                      <span className="font-semibold text-zinc-600">{t("المهارات (مفصولة بفاصلة)", "Skills (comma-separated)")}</span>
                      <input
                        type="text"
                        value={skillsText}
                        onChange={(e) => setSkillsText(e.target.value)}
                        placeholder="Figma, Premiere, Meta Ads"
                        className="mt-1 w-full brutal-input px-2.5 py-1.5"
                      />
                    </label>
                    <div className="flex justify-end gap-2 pt-2">
                      <button type="button" onClick={() => setEditingInfo(false)} className="brutal-btn-outline px-3 py-1.5 cursor-pointer">
                        {t("إلغاء", "Cancel")}
                      </button>
                      <button
                        type="submit"
                        disabled={savingInfo}
                        className="px-4 py-1.5 bg-red-600 hover:bg-red-700 text-white font-semibold rounded-lg cursor-pointer disabled:opacity-50"
                      >
                        {savingInfo ? t("جارٍ الحفظ…", "Saving…") : t("حفظ التعديلات ✓", "Save Changes ✓")}
                      </button>
                    </div>
                  </form>
                ) : (
                  <div className="ui-card p-4 grid grid-cols-2 sm:grid-cols-3 gap-3">
                    <div>
                      <span className="text-[10.5px] text-zinc-400 block">{t("القسم", "Department")}</span>
                      <strong className="text-zinc-900 dark:text-white">{formatDepartment(worker.department)}</strong>
                    </div>
                    <div>
                      <span className="text-[10.5px] text-zinc-400 block">{t("التعاقد", "Employment")}</span>
                      <strong className="text-zinc-900 dark:text-white">{formatEmploymentType(worker.employmentType)}</strong>
                    </div>
                    <div>
                      <span className="text-[10.5px] text-zinc-400 block">{t("أجر الساعة", "Hourly Rate")}</span>
                      <strong className="font-code text-emerald-700">EGP {worker.hourlyRate || settings.defaultHourlyRate}/h</strong>
                    </div>
                    <div>
                      <span className="text-[10.5px] text-zinc-400 block">{t("الهاتف", "Phone")}</span>
                      <strong className="font-code">{worker.phone || "—"}</strong>
                    </div>
                    <div>
                      <span className="text-[10.5px] text-zinc-400 block">{t("الموقع", "Location")}</span>
                      <strong>{[worker.government, worker.city].filter(Boolean).join(", ") || "—"}</strong>
                    </div>
                    <div>
                      <span className="text-[10.5px] text-zinc-400 block">{t("تاريخ التعيين", "Join Date")}</span>
                      <strong className={`font-code ${worker.hireDate ? "" : "text-amber-600"}`}>
                        {worker.hireDate || t("غير محدد", "Not set")}
                      </strong>
                    </div>
                    <div className="col-span-2 sm:col-span-3">
                      <span className="text-[10.5px] text-zinc-400 block mb-1">{t("المهارات", "Skills")}</span>
                      {worker.skills && worker.skills.length > 0 ? (
                        <div className="flex flex-wrap gap-1">
                          {worker.skills.map((s) => (
                            <span key={s} className="rounded-full bg-zinc-100 dark:bg-zinc-800 px-2.5 py-0.5 text-[10.5px] font-medium">
                              {s}
                            </span>
                          ))}
                        </div>
                      ) : (
                        <span className="text-zinc-400">—</span>
                      )}
                    </div>
                  </div>
                )}

                {/* Account Lifecycle Controls (Soft Deactivate / Delete) */}
                {worker.status !== "pending" && (
                  <div className="ui-card p-3.5 flex flex-wrap items-center justify-between gap-2 bg-zinc-50/70 dark:bg-zinc-900/70">
                    <div>
                      <p className="font-semibold text-zinc-800 dark:text-zinc-200">
                        {t("إدارة حالة الموظف", "Lifecycle & Offboarding")}
                      </p>
                      <p className="text-[10.5px] text-zinc-500">
                        {t("يمكنك تعطيل الحساب مؤقتاً مع الاحتفاظ بسجلات الرواتب والمهام.", "Deactivate safely to pause attendance & payroll without deleting history.")}
                      </p>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => void handleToggleInactive()}
                        className={`px-3 py-1.5 rounded-lg border text-[11px] font-semibold cursor-pointer ${
                          worker.status === "inactive"
                            ? "border-emerald-300 bg-emerald-50 text-emerald-800 hover:bg-emerald-600 hover:text-white"
                            : "border-amber-300 bg-amber-50 text-amber-800 hover:bg-amber-600 hover:text-white"
                        }`}
                      >
                        {worker.status === "inactive" ? t("إعادة تفعيل", "Reactivate") : t("نقل لغير نشط", "Mark Inactive")}
                      </button>
                      {onDeleteWorker && (
                        <button
                          type="button"
                          onClick={() => onDeleteWorker(worker)}
                          className="px-3 py-1.5 rounded-lg border border-red-200 bg-red-50 text-red-700 hover:bg-red-600 hover:text-white text-[11px] font-semibold cursor-pointer"
                        >
                          {t("حذف نهائي", "Delete")}
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* TAB 2: CONTRACT & LEAVE */}
            {tab === "contract" && (
              <WorkerLeaveProfileCard key={worker.id} worker={worker} holidays={holidays} adminEmail={adminEmail} />
            )}

            {/* TAB 3: ATTENDANCE & SHIFTS */}
            {tab === "attendance" && (
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-[11px] text-zinc-500">
                    {t("أحدث 30 شيفت مسجل (اضغط لتعديل وقت الحضور/الانصراف).", "Latest 30 recorded shifts (click any row to fix times or close).")}
                  </p>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => setExcuseOpen({ kind: "overtime" })}
                      className="px-2.5 py-1 rounded-lg bg-violet-50 border border-violet-200 text-violet-800 text-[11px] font-semibold hover:bg-violet-100 cursor-pointer"
                    >
                      ⚡ {t("+ اعتماد إضافي", "+ Credit OT")}
                    </button>
                    <button
                      type="button"
                      onClick={() => setManualSessionTarget("new")}
                      className="px-2.5 py-1 rounded-lg bg-zinc-900 text-white text-[11px] font-semibold hover:bg-red-600 cursor-pointer"
                    >
                      + {t("تسجيل شيفت يدوي", "Log Manual Shift")}
                    </button>
                  </div>
                </div>

                {workerSessions.length === 0 ? (
                  <div className="ui-card p-6 text-center text-zinc-400">
                    {t("لا توجد شيفتات مسجلة لهذا الموظف بعد.", "No shifts recorded for this worker yet.")}
                  </div>
                ) : (
                  <div className="space-y-2">
                    {workerSessions.map((s) => {
                      const dKey = sessionDateYmd(s) || s.date || "—";
                      const approvedOtMins = approvedOtByDate.get(dKey) ?? s.overtimeMinutes ?? 0;
                      const hrs = Math.round(
                        sessionHours(s, liveNowMs, {
                          standardHours: stdHours,
                          approvedOvertimeMinutes: approvedOtMins,
                        }) * 10,
                      ) / 10;
                      const toDateSafe = (v: unknown): Date | null => {
                        if (!v) return null;
                        if (v instanceof Date) return v;
                        if (typeof (v as { toDate?: () => Date }).toDate === "function") {
                          return (v as { toDate: () => Date }).toDate();
                        }
                        if (typeof (v as { seconds?: number }).seconds === "number") {
                          return new Date((v as { seconds: number }).seconds * 1000);
                        }
                        if (typeof v === "number" || typeof v === "string") {
                          const d = new Date(v);
                          return Number.isNaN(d.getTime()) ? null : d;
                        }
                        return null;
                      };
                      const inDate = toDateSafe(s.startTime) ?? toDateSafe(s.loginTime);
                      const outDate = toDateSafe(s.endTime) ?? toDateSafe(s.logoutTime);
                      return (
                        <div
                          key={s.id}
                          className="ui-card p-3 flex flex-wrap items-center justify-between gap-2"
                        >
                          <div>
                            <div className="flex items-center gap-2">
                              <span className="font-code font-bold text-zinc-900 dark:text-white">{dKey}</span>
                              <span
                                className={`rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                                  s.isActive
                                    ? "bg-emerald-50 text-emerald-700 border border-emerald-200"
                                    : s.isLate
                                      ? "bg-amber-50 text-amber-800 border border-amber-200"
                                      : "bg-zinc-100 text-zinc-700 border border-zinc-200"
                                }`}
                              >
                                {s.isActive ? t("نشط", "Active") : s.isLate ? t("متأخر", "Late") : t("مكتمل", "Completed")}
                              </span>
                            </div>
                            <p className="text-[11px] text-zinc-500 mt-0.5 font-code">
                              {inDate ? formatCairoTime(inDate) : "—"} → {outDate ? formatCairoTime(outDate) : s.isActive ? t("مستمر", "Active") : "—"} ·{" "}
                              <strong className="text-zinc-900 dark:text-zinc-100">{hrs}h</strong>
                            </p>
                          </div>
                          <button
                            type="button"
                            onClick={() =>
                              setManualSessionTarget({
                                id: s.id,
                                date: dKey,
                                loginTime: s.loginTime as ManualSessionTarget["loginTime"],
                                startTime: s.startTime as ManualSessionTarget["startTime"],
                                logoutTime: s.logoutTime as ManualSessionTarget["logoutTime"],
                                endTime: s.endTime as ManualSessionTarget["endTime"],
                                overtimeMinutes: s.overtimeMinutes,
                                shiftNote: s.shiftNote,
                                isActive: s.isActive,
                              })
                            }
                            className="px-2.5 py-1 rounded-lg border border-zinc-200 bg-zinc-50 hover:bg-zinc-900 hover:text-white text-[11px] font-semibold cursor-pointer transition-colors"
                          >
                            {s.isActive ? t("إغلاق / تعديل", "Fix / Close") : t("تعديل", "Edit")}
                          </button>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {/* TAB 4: PAYROLL & ADJUSTMENTS */}
            {tab === "payroll" && (
              <div className="space-y-3">
                {payroll ? (
                  <div className="ui-card p-4 grid grid-cols-2 sm:grid-cols-4 gap-3 bg-emerald-50/40 dark:bg-emerald-950/20 border-emerald-200">
                    <div>
                      <span className="text-[10px] text-zinc-500 block">{t("الأيام / الساعات", "Days / Hours")}</span>
                      <strong className="font-code">{payroll.daysWorked}/{payroll.expectedWorkDays}d · {payroll.totalHours}h</strong>
                    </div>
                    <div>
                      <span className="text-[10px] text-zinc-500 block">{t("الأساسي + الإضافي", "Base + OT")}</span>
                      <strong className="font-code text-emerald-700">EGP {Math.round(payroll.basePay + payroll.overtimePay)}</strong>
                    </div>
                    <div>
                      <span className="text-[10px] text-zinc-500 block">{t("الخصومات", "Deductions")}</span>
                      <strong className="font-code text-red-600">
                        -EGP {Math.round(payroll.absencePenalty + payroll.totalLatePenaltyEgp + payroll.manualDeductions + payroll.salaryAdvances)}
                      </strong>
                    </div>
                    <div>
                      <span className="text-[10px] text-zinc-500 block">{t("صافي المستحق", "Net Payable")}</span>
                      <strong className="font-code text-sm text-emerald-700">EGP {payroll.netPayable}</strong>
                    </div>
                  </div>
                ) : (
                  <div className="ui-card p-3 flex items-center justify-between bg-zinc-50/70">
                    <span className="text-zinc-600">
                      {t("افتح مركز الرواتب لعرض كشف الحساب الكامل للدورة.", "Open HR Payroll Center to inspect full cycle net calculation.")}
                    </span>
                    <Link href="/admin/hr?tab=payroll" className="font-semibold text-red-600 hover:underline">
                      {t("مركز الرواتب ←", "Payroll Center →")}
                    </Link>
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="font-bold text-zinc-700 dark:text-zinc-300">
                    {t(`البونص والخصومات والسلف (${workerAdjs.length})`, `Payroll Adjustments (${workerAdjs.length})`)}
                  </span>
                  <div className="flex items-center gap-1.5">
                    {onOpenAdjustment && (
                      <>
                        <button
                          type="button"
                          onClick={() => onOpenAdjustment(worker, "bonus")}
                          className="px-2.5 py-1 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-800 font-semibold text-[11px] hover:bg-emerald-600 hover:text-white cursor-pointer"
                        >
                          + {t("بونص", "Bonus")}
                        </button>
                        <button
                          type="button"
                          onClick={() => onOpenAdjustment(worker, "deduction")}
                          className="px-2.5 py-1 rounded-lg bg-red-50 border border-red-200 text-red-800 font-semibold text-[11px] hover:bg-red-600 hover:text-white cursor-pointer"
                        >
                          − {t("خصم", "Deduction")}
                        </button>
                      </>
                    )}
                    {onOpenPayslip && (
                      <button
                        type="button"
                        onClick={() => {
                          onClose();
                          onOpenPayslip(worker);
                        }}
                        className="px-2.5 py-1 rounded-lg bg-zinc-900 text-white font-semibold text-[11px] hover:bg-red-600 cursor-pointer"
                      >
                        📄 {t("كشف الراتب الكامل", "Full Payslip")}
                      </button>
                    )}
                  </div>
                </div>

                {workerAdjs.length === 0 ? (
                  <p className="ui-card p-4 text-center text-zinc-400">
                    {t("لا توجد مكافآت أو خصومات مسجلة.", "No bonuses, deductions, or advances recorded.")}
                  </p>
                ) : (
                  <div className="space-y-1.5">
                    {workerAdjs.slice(0, 15).map((a) => (
                      <div key={a.id} className="ui-card p-2.5 flex items-center justify-between gap-2">
                        <div className="min-w-0">
                          <span className="font-semibold capitalize">{a.type}</span> ·{" "}
                          <span className="font-code text-zinc-400">{a.date}</span>
                          {a.reason && <p className="text-[10.5px] text-zinc-500 truncate">{a.reason}</p>}
                        </div>
                        <strong
                          className={`font-code shrink-0 ${
                            a.type === "bonus" || a.type === "allowance" ? "text-emerald-700" : "text-red-600"
                          }`}
                        >
                          {a.type === "bonus" || a.type === "allowance" ? "+" : "-"}EGP {a.amount}
                        </strong>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* TAB 5: TASKS & DIRECTIVES */}
            {tab === "tasks" && (
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <span className="font-bold text-zinc-700 dark:text-zinc-300">
                    {t(`المهام المسندة (${tasks.length})`, `Assigned Directives (${tasks.length})`)}
                  </span>
                  {onAssignTask && (
                    <button
                      type="button"
                      onClick={() => onAssignTask(worker)}
                      className="px-3 py-1 bg-red-600 hover:bg-red-700 text-white font-semibold rounded-lg text-[11px] cursor-pointer"
                    >
                      + {t("إسناد مهمة جديدة", "Assign New Task")}
                    </button>
                  )}
                </div>

                {tasks.length === 0 ? (
                  <p className="ui-card p-6 text-center text-zinc-400">
                    {t("لا توجد مهام مسندة حالياً.", "No tasks currently assigned.")}
                  </p>
                ) : (
                  <div className="space-y-2">
                    {tasks.map((tk) => (
                      <div key={tk.id} className="ui-card p-3 flex items-center justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-semibold truncate">{tk.title}</span>
                            <span className="rounded-full border border-zinc-200 bg-zinc-50 px-2 py-0.5 text-[9.5px] font-semibold uppercase">
                              {tk.status === "pending-approval"
                                ? "Review by Sherif"
                                : tk.status === "edit"
                                  ? "AM Edit"
                                  : tk.status}
                            </span>
                          </div>
                          <p className="text-[10.5px] text-zinc-500 mt-0.5">
                            {tk.projectName || "General"} · {tk.priority || "medium"} · {formatDue(tk.dueDate)}
                          </p>
                        </div>
                        {onEditTask && (
                          <button
                            type="button"
                            onClick={() => onEditTask(tk.id)}
                            className="shrink-0 px-2.5 py-1 rounded-lg border border-zinc-200 hover:bg-zinc-900 hover:text-white text-[11px] font-semibold cursor-pointer"
                          >
                            ✏️ {t("تعديل", "Edit")}
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      {manualSessionTarget && (
        <ManualSessionModal
          worker={worker}
          existingSession={manualSessionTarget === "new" ? null : manualSessionTarget}
          settings={settings}
          adminEmail={adminEmail}
          onClose={() => setManualSessionTarget(null)}
        />
      )}

      {excuseOpen && (
        <HrExcuseModal
          worker={worker}
          date={cairoYmd()}
          defaultKind={excuseOpen.kind}
          settings={settings}
          holidays={holidays}
          adminEmail={adminEmail}
          onClose={() => setExcuseOpen(null)}
        />
      )}
    </ModalPortal>
  );
}
