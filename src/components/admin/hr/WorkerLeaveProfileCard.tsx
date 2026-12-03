"use client";

import { useEffect, useMemo, useState } from "react";
import {
  computeLeaveAccrual,
  effectiveLeaveDaysForRequest,
  leavePhaseLabelAr,
  leavePhaseLabelEn,
  policyConfigFromSettings,
  priorUsedRecordedOn,
  ymd,
  type LeaveLawType,
} from "@/lib/admin/hrPolicy2026";
import { DEFAULT_HR_SETTINGS, type HolidayItem, type HrSettings } from "@/lib/admin/hrReports";
import {
  revokeApprovedLeaveRequest,
  saveWorkerLeaveProfile,
  subscribeApprovedPolicyRequests,
  subscribeHrSettings,
  type ApprovedRequestRow,
} from "@/lib/admin/hrSettings";
import { db } from "@/lib/firebase";
import { sendExpoPushToWorkers } from "@/lib/chatNotifications";
import { toast, confirmDialog } from "@/lib/admin/feedback";
import { logActivity } from "@/lib/admin/activity";
import { useHrLang } from "@/lib/admin/hrI18n";

interface Props {
  worker: {
    id: string;
    firstName?: string;
    lastName?: string;
    hireDate?: string;
    attendanceStartDate?: string;
    leaveLawType?: LeaveLawType;
    priorUsedLeaveDays?: number;
    carriedOverLeaveDays?: number;
    carryOverApprovedBy?: string;
    hourlyRate?: number;
    expectedSalary?: number | string;
    createdAt?: { toDate: () => Date };
  };
  adminEmail?: string;
  holidays?: HolidayItem[];
  onSaved?: () => void;
}

function shiftDateMonths(monthsAgo: number): string {
  const d = new Date();
  d.setMonth(d.getMonth() - monthsAgo);
  return ymd(d);
}

/**
 * Progressive-disclosure HR-POL-2026 onboarding & leave editor:
 * - Primary view: Company Joining Date, Monthly Salary <-> Hourly Rate, System Attendance Start Date.
 * - Collapsible "Advanced Leave Rules & Carry-Over": Labor Law 15d vs 21d, Prior Used Days,
 *   Carry-Over Balance & Approved Leave cancellation.
 */
export default function WorkerLeaveProfileCard({ worker, adminEmail = "admin", holidays = [], onSaved }: Props) {
  const { isAr, dir, t } = useHrLang();
  const [settings, setSettings] = useState<HrSettings>(DEFAULT_HR_SETTINGS);
  const [approvedRequests, setApprovedRequests] = useState<ApprovedRequestRow[]>([]);

  const [hireDate, setHireDate] = useState(worker.hireDate ?? "");
  const [attendanceStartDate, setAttendanceStartDate] = useState(worker.attendanceStartDate ?? "");
  const [leaveLawType, setLeaveLawType] = useState<LeaveLawType>(
    worker.leaveLawType === "legacy_21" ? "legacy_21" : "new_15",
  );
  const [hourlyRate, setHourlyRate] = useState<number>(worker.hourlyRate ?? 31.25);
  const [monthlySalary, setMonthlySalary] = useState<string>(
    worker.expectedSalary != null
      ? String(worker.expectedSalary)
      : String(Math.round((worker.hourlyRate ?? 31.25) * 192)),
  );
  const [priorUsed, setPriorUsed] = useState<number>(worker.priorUsedLeaveDays ?? 0);
  const [carry, setCarry] = useState<number>(worker.carriedOverLeaveDays ?? 0);
  const [approvedBy, setApprovedBy] = useState(worker.carryOverApprovedBy ?? adminEmail);
  const [showAdvanced, setShowAdvanced] = useState(
    () =>
      worker.leaveLawType === "legacy_21" ||
      (worker.priorUsedLeaveDays ?? 0) > 0 ||
      (worker.carriedOverLeaveDays ?? 0) > 0,
  );
  const [saving, setSaving] = useState(false);

  useEffect(() => subscribeHrSettings(setSettings), []);
  useEffect(() => subscribeApprovedPolicyRequests(setApprovedRequests), []);

  const todayYmd = ymd(new Date());
  const fallback = worker.createdAt?.toDate ? ymd(worker.createdAt.toDate()) : "";
  const effectiveHire = hireDate || fallback;

  const workerLeaveReqs = useMemo(
    () =>
      approvedRequests.filter(
        (r) =>
          r.workerId === worker.id &&
          (r.type === "annual_leave" ||
            r.type === "emergency_leave" ||
            r.type === "unpaid_leave" ||
            r.type === "sick_leave") &&
          r.exceptionDate,
      ),
    [approvedRequests, worker.id],
  );

  const handleRevokeLeave = async (req: ApprovedRequestRow) => {
    const effDays = effectiveLeaveDaysForRequest(req, settings.weekendDays || [5, 6], holidays);
    const fullName = `${worker.firstName ?? ""} ${worker.lastName ?? ""}`.trim() || "Worker";
    const ok = await confirmDialog({
      title: t("إلغاء الإجازة المعتمدة وإرجاع الرصيد؟", "Cancel approved leave & restore balance?"),
      message: t(
        `هل تريد إلغاء إجازة ${fullName} بتاريخ ${req.exceptionDate}${req.endDate && req.endDate !== req.exceptionDate ? ` إلى ${req.endDate}` : ""} (${effDays} يوم عمل) وإرجاع الأيام إلى رصيد إجازاته فوراً؟`,
        `Cancel ${fullName}'s approved leave (${req.exceptionDate}${req.endDate && req.endDate !== req.exceptionDate ? ` → ${req.endDate}` : ""}, ${effDays} working day(s)) and restore their leave balance immediately?`,
      ),
      confirmLabel: t("إلغاء الإجازة وإرجاع الرصيد ↩", "Cancel Leave & Restore ↩"),
      tone: "danger",
    });
    if (!ok) return;
    try {
      await revokeApprovedLeaveRequest(req.id, adminEmail);
      void sendExpoPushToWorkers(db, {
        recipientUids: [worker.id],
        title: "تم إلغاء الإجازة وإرجاع الرصيد ↩",
        body: `تم إلغاء إجازتك بتاريخ ${req.exceptionDate} وإرجاع ${effDays} يوم إلى رصيد إجازاتك السنوية.`,
        tab: "exceptions",
      });
      void logActivity({
        action: "rejected",
        entity: "hr",
        entityId: req.id,
        label: `Revoked approved leave (${req.exceptionDate}, ${effDays}d) for ${fullName}`,
        detail: "Leave balance restored",
      });
      toast.success(
        t(
          `تم إلغاء الإجازة وإرجاع ${effDays} يوم إلى رصيد ${fullName}`,
          `Leave cancelled & ${effDays}d restored to ${fullName}'s balance`,
        ),
      );
    } catch (e) {
      toast.error(t("تعذر إلغاء الإجازة", "Failed to cancel leave"), {
        description: e instanceof Error ? e.message : String(e),
      });
    }
  };

  const usedLeave = useMemo(
    () =>
      approvedRequests
        .filter((r) => r.workerId === worker.id && (r.type === "annual_leave" || r.type === "emergency_leave") && r.exceptionDate)
        .map((r) => ({ date: r.exceptionDate, days: effectiveLeaveDaysForRequest(r, settings.weekendDays || [5, 6], holidays) }))
        .filter((u) => u.days > 0),
    [approvedRequests, worker.id, settings.weekendDays, holidays],
  );

  const preview = useMemo(() => {
    if (!effectiveHire) return null;
    return computeLeaveAccrual(
      effectiveHire,
      new Date(),
      {
        leaveLawType,
        usedLeave,
        carriedOverApproved: carry,
        priorUsedLeaveDays: priorUsed,
        priorUsedAsOf: priorUsedRecordedOn({ attendanceStartDate }, settings),
      },
      policyConfigFromSettings(settings),
    );
  }, [effectiveHire, leaveLawType, usedLeave, carry, priorUsed, attendanceStartDate, settings]);

  const dirty =
    hireDate !== (worker.hireDate ?? "") ||
    attendanceStartDate !== (worker.attendanceStartDate ?? "") ||
    leaveLawType !== (worker.leaveLawType === "legacy_21" ? "legacy_21" : "new_15") ||
    hourlyRate !== (worker.hourlyRate ?? 31.25) ||
    monthlySalary !==
      (worker.expectedSalary != null
        ? String(worker.expectedSalary)
        : String(Math.round((worker.hourlyRate ?? 31.25) * 192))) ||
    priorUsed !== (worker.priorUsedLeaveDays ?? 0) ||
    carry !== (worker.carriedOverLeaveDays ?? 0) ||
    approvedBy !== (worker.carryOverApprovedBy || adminEmail);

  const save = async () => {
    if (carry > 0 && !approvedBy.trim()) {
      toast.warning(
        t(
          "ترحيل الإجازات يتطلب كتابة اسم المدير المعتمد.",
          "Carry-over requires the approving manager's name.",
        ),
      );
      return;
    }
    setSaving(true);
    try {
      await saveWorkerLeaveProfile(worker.id, {
        hireDate: hireDate || null,
        attendanceStartDate: attendanceStartDate || null,
        leaveLawType,
        hourlyRate: Number.isFinite(hourlyRate) && hourlyRate > 0 ? hourlyRate : 31.25,
        expectedSalary: monthlySalary ? Number(monthlySalary) || monthlySalary : null,
        priorUsedLeaveDays: priorUsed,
        carriedOverLeaveDays: carry,
        carryOverApprovedBy: approvedBy.trim() || adminEmail,
      });
      void logActivity({
        action: "updated",
        entity: "worker",
        entityId: worker.id,
        label: `Contract & leave profile updated for ${`${worker.firstName ?? ""} ${worker.lastName ?? ""}`.trim()} (joined ${hireDate || "—"}, law ${leaveLawType}, system start ${attendanceStartDate || "auto"}, rate ${hourlyRate} EGP/h)`,
      });
      toast.success(t("تم حفظ بيانات التعيين والراتب والإجازات ✓", "Contract, rate & leave profile saved ✓"));
      onSaved?.();
    } catch (e) {
      toast.error(t("تعذر الحفظ", "Could not save"), { description: e instanceof Error ? e.message : String(e) });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div dir={dir} className="ui-card p-4 space-y-3.5">
      {/* Compact Header + Live Tenure Pill */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-200 dark:border-zinc-800 pb-2.5">
        <div>
          <h4 className="font-bold text-xs uppercase text-zinc-950 dark:text-white flex items-center gap-1.5">
            <span>🗓️</span>
            <span>{t("التعيين والراتب ورصيد الإجازات", "Contract, Rate & Leave Profile")}</span>
          </h4>
        </div>
        {preview && (
          <span className="px-2.5 py-0.5 rounded-full bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 text-emerald-800 dark:text-emerald-300 text-[11px] font-semibold">
            {isAr ? leavePhaseLabelAr(preview) : leavePhaseLabelEn(preview)} · {preview.balance}
            {t(" يوم متاح", "d left")}
          </span>
        )}
      </div>

      {/* Essential 1: Join Date + Presets & System Start Date */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
        <div className="p-3 bg-zinc-50/70 dark:bg-zinc-800/40 border border-zinc-200/80 dark:border-zinc-800 rounded-xl space-y-2">
          <div className="flex items-center justify-between">
            <span className="font-semibold text-zinc-800 dark:text-zinc-200">
              {t("١. تاريخ التعيين الفعلي", "1. Company Joining Date")}
            </span>
            <span className="text-[10px] text-zinc-400">{t("للإجازات والاختبار", "Leave & probation")}</span>
          </div>
          <input
            type="date"
            id={`worker-hire-date-${worker.id}`}
            value={hireDate}
            onChange={(e) => setHireDate(e.target.value)}
            className="w-full brutal-input px-2.5 py-1.5 font-semibold"
          />
          <div className="flex flex-wrap gap-1">
            {[
              { ar: "اليوم", en: "Today", hire: todayYmd, sys: todayYmd },
              { ar: "6 أشهر", en: "6m", hire: shiftDateMonths(6), sys: todayYmd },
              { ar: "سنة", en: "1y", hire: shiftDateMonths(12), sys: todayYmd },
              { ar: "سنتين+", en: "2y+", hire: shiftDateMonths(24), sys: todayYmd },
            ].map((p) => (
              <button
                key={p.en}
                type="button"
                onClick={() => {
                  setHireDate(p.hire);
                  if (!attendanceStartDate) setAttendanceStartDate(p.sys);
                }}
                className="px-2 py-0.5 rounded border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 hover:bg-zinc-900 hover:text-white text-[10px] font-semibold cursor-pointer transition-colors"
              >
                {isAr ? p.ar : p.en}
              </button>
            ))}
          </div>
          {!hireDate && fallback && (
            <p className="text-[10px] text-amber-600 font-medium">
              {t(`⚠ مؤقتًا من تسجيل الحساب (${fallback})`, `⚠ Falling back to sign-up date (${fallback})`)}
            </p>
          )}
        </div>

        <div className="p-3 bg-zinc-50/70 dark:bg-zinc-800/40 border border-zinc-200/80 dark:border-zinc-800 rounded-xl space-y-2">
          <div className="flex items-center justify-between">
            <span className="font-semibold text-zinc-800 dark:text-zinc-200">
              {t("٢. بدء حساب الحضور بالنظام", "2. System Attendance Start")}
            </span>
            <button
              type="button"
              onClick={() => setAttendanceStartDate(todayYmd)}
              className="text-[10px] text-emerald-700 dark:text-emerald-400 underline cursor-pointer font-semibold"
            >
              {t("اليوم", "Today")}
            </button>
          </div>
          <input
            type="date"
            id={`worker-attendance-start-${worker.id}`}
            value={attendanceStartDate}
            onChange={(e) => setAttendanceStartDate(e.target.value)}
            className="w-full brutal-input px-2.5 py-1.5 font-semibold"
          />
          <p className="text-[10px] text-zinc-500">
            {t("لا تُخصم أيام غياب قبل هذا التاريخ.", "Zero absence deductions before this date.")}
          </p>
        </div>
      </div>

      {/* Essential 2: Hourly Rate <-> Monthly Salary */}
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs p-3 bg-emerald-50/40 dark:bg-emerald-950/20 border border-emerald-200/80 dark:border-emerald-900/60 rounded-xl">
        <label className="block">
          <span className="text-zinc-800 dark:text-zinc-200 font-semibold flex items-center justify-between">
            <span>{t("أجر الساعة (ج.م/س)", "Hourly Rate (EGP/h)")}</span>
            <span className="text-[10px] text-emerald-700 font-code">
              ~EGP {Math.round(hourlyRate * 192).toLocaleString()}
            </span>
          </span>
          <input
            type="number"
            min={1}
            step={0.25}
            value={hourlyRate}
            onChange={(e) => {
              const r = Math.max(0, parseFloat(e.target.value) || 0);
              setHourlyRate(r);
              setMonthlySalary(String(Math.round(r * 192)));
            }}
            className="mt-1 w-full brutal-input px-2.5 py-1.5 font-semibold font-code"
          />
        </label>

        <label className="block">
          <span className="text-zinc-800 dark:text-zinc-200 font-semibold flex items-center justify-between">
            <span>{t("الراتب الشهري (÷ 192 س)", "Monthly Salary (÷ 192h)")}</span>
            <button
              type="button"
              onClick={() => {
                const sal = parseFloat(monthlySalary) || 0;
                if (sal > 0) setHourlyRate(Math.round((sal / 192) * 100) / 100);
              }}
              className="text-[10px] text-emerald-700 underline cursor-pointer font-semibold"
            >
              {t("حساب الساعة", "Calc rate")}
            </button>
          </span>
          <input
            type="number"
            min={0}
            step={100}
            value={monthlySalary}
            onChange={(e) => {
              const val = e.target.value;
              setMonthlySalary(val);
              const sal = parseFloat(val) || 0;
              if (sal > 0) setHourlyRate(Math.round((sal / 192) * 100) / 100);
            }}
            className="mt-1 w-full brutal-input px-2.5 py-1.5 font-semibold font-code"
          />
        </label>
      </div>

      {/* Collapsible Advanced Section (Law 15d/21d, Prior Used, Carry-Over, Approved Leave List) */}
      <div className="rounded-xl border border-zinc-200/80 dark:border-zinc-800 bg-zinc-50/50 dark:bg-zinc-900/50 overflow-hidden">
        <button
          type="button"
          aria-expanded={showAdvanced}
          onClick={() => setShowAdvanced((v) => !v)}
          className="w-full px-3.5 py-2.5 flex items-center justify-between text-xs font-semibold text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100/70 dark:hover:bg-zinc-800/50 cursor-pointer"
        >
          <span className="flex items-center gap-2">
            <span>⚖️</span>
            <span>{t("خيارات متقدمة: قانون العمل والترحيل والإجازات المعتمدة", "Advanced: Labor Law Tier, Prior Used, Carry-Over & Approved Leave")}</span>
            {(leaveLawType === "legacy_21" || priorUsed > 0 || carry > 0 || workerLeaveReqs.length > 0) && (
              <span className="rounded-full bg-indigo-100 text-indigo-800 px-2 py-0.5 text-[10px] font-bold">
                {workerLeaveReqs.length > 0 ? `${workerLeaveReqs.length} leave` : "Custom"}
              </span>
            )}
          </span>
          <span className="text-[11px] text-zinc-400">{showAdvanced ? "▴" : "▾"}</span>
        </button>

        {showAdvanced && (
          <div className="p-3.5 border-t border-zinc-200/70 dark:border-zinc-800 space-y-3 text-xs">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setLeaveLawType("new_15")}
                className={`text-start p-2.5 rounded-xl border cursor-pointer transition-all ${
                  leaveLawType === "new_15"
                    ? "border-red-500 bg-red-50/70 dark:bg-red-950/30 font-semibold"
                    : "border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900"
                }`}
              >
                <div className="flex items-center justify-between">
                  <span>{t("قانون جديد (15 يوم سنة أولى)", "New Law (15d Year 1)")}</span>
                  {leaveLawType === "new_15" && <span className="text-red-600">✓</span>}
                </div>
                <p className="text-[10px] text-zinc-500 mt-0.5">{t("1.25/شهر أول سنة ثم 21 يوم", "7.5d @ 6mo, 21d/yr after Year 1")}</p>
              </button>
              <button
                type="button"
                onClick={() => setLeaveLawType("legacy_21")}
                className={`text-start p-2.5 rounded-xl border cursor-pointer transition-all ${
                  leaveLawType === "legacy_21"
                    ? "border-red-500 bg-red-50/70 dark:bg-red-950/30 font-semibold"
                    : "border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900"
                }`}
              >
                <div className="flex items-center justify-between">
                  <span>{t("قانون قديم (21 يوم سنة أولى)", "Old Law (21d Year 1)")}</span>
                  {leaveLawType === "legacy_21" && <span className="text-red-600">✓</span>}
                </div>
                <p className="text-[10px] text-zinc-500 mt-0.5">{t("1.75/شهر من أول سنة", "1.75d/mo from day one")}</p>
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
              <label className="block">
                <span className="text-[11px] font-semibold text-zinc-600 dark:text-zinc-300">
                  {t("مستهلك قبل النظام (يوم)", "Prior Used Leave (d)")}
                </span>
                <input
                  type="number"
                  min={0}
                  step={0.5}
                  value={priorUsed}
                  onChange={(e) => setPriorUsed(Math.max(0, parseFloat(e.target.value) || 0))}
                  className="mt-1 w-full brutal-input px-2.5 py-1.5 font-code"
                />
              </label>
              <label className="block">
                <span className="text-[11px] font-semibold text-zinc-600 dark:text-zinc-300">
                  {t("رصيد مرحّل معتمد (يوم)", "Approved Carry-Over (d)")}
                </span>
                <input
                  type="number"
                  min={0}
                  step={0.5}
                  value={carry}
                  onChange={(e) => setCarry(Math.max(0, parseFloat(e.target.value) || 0))}
                  className="mt-1 w-full brutal-input px-2.5 py-1.5 font-code"
                />
              </label>
              <label className="block">
                <span className="text-[11px] font-semibold text-zinc-600 dark:text-zinc-300">
                  {t("اعتمد الترحيل بواسطة", "Carry-Over Approved By")}
                </span>
                <input
                  type="text"
                  value={approvedBy}
                  placeholder={t("اسم المدير", "Manager name")}
                  onChange={(e) => setApprovedBy(e.target.value)}
                  className="mt-1 w-full brutal-input px-2.5 py-1.5"
                />
              </label>
            </div>

            {workerLeaveReqs.length > 0 && (
              <div className="p-2.5 bg-amber-50/60 dark:bg-amber-950/20 border border-amber-200/80 dark:border-amber-800/60 rounded-xl space-y-1.5">
                <div className="font-semibold text-amber-950 dark:text-amber-200 text-[11px]">
                  {t(`🌴 الإجازات المعتمدة (${workerLeaveReqs.length})`, `🌴 Approved Leave Requests (${workerLeaveReqs.length})`)}
                </div>
                {workerLeaveReqs.map((req) => {
                  const effDays = effectiveLeaveDaysForRequest(req, settings.weekendDays || [5, 6], holidays);
                  return (
                    <div
                      key={req.id}
                      className="p-2 bg-white dark:bg-zinc-900 border border-zinc-200/80 rounded-lg flex items-center justify-between gap-2"
                    >
                      <div className="min-w-0 truncate">
                        <span className="font-semibold">{req.type.replace(/_/g, " ")}</span>{" "}
                        <span className="text-emerald-700 font-semibold">({effDays}d)</span> ·{" "}
                        <span className="font-code text-zinc-500">
                          {req.exceptionDate}
                          {req.endDate && req.endDate !== req.exceptionDate ? ` → ${req.endDate}` : ""}
                        </span>
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleRevokeLeave(req)}
                        className="shrink-0 px-2 py-0.5 bg-red-50 hover:bg-red-600 text-red-700 hover:text-white border border-red-200 rounded text-[10px] font-semibold cursor-pointer"
                      >
                        {t("↩ إلغاء", "↩ Revoke")}
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Live Preview & Save Footer */}
      <div className="pt-2.5 border-t border-zinc-200 dark:border-zinc-800 flex flex-wrap items-center justify-between gap-2">
        {preview ? (
          <div className="text-[11px] text-zinc-600 dark:text-zinc-300">
            {t("المتراكم:", "Accrued:")} <strong>{preview.accruedDays}d</strong>
            {preview.totalCarryOverDays > 0 ? ` + ${preview.totalCarryOverDays}d carry` : ""}
            {priorUsed > 0 ? ` − ${priorUsed}d prior` : ""} ={" "}
            <strong className="text-emerald-700 dark:text-emerald-400">
              {preview.balance}d {t("صافي", "net")}
            </strong>
            <span className="text-zinc-400 ms-2">({preview.serviceMonths} mo)</span>
          </div>
        ) : (
          <p className="text-[11px] text-zinc-400">
            {t("حدد تاريخ التعيين لحساب الرصيد.", "Set joining date to calculate leave.")}
          </p>
        )}
        <button
          type="button"
          disabled={!dirty || saving}
          onClick={() => void save()}
          className="px-4 py-1.5 bg-red-600 hover:bg-red-700 text-white text-xs font-semibold rounded-lg shadow-xs cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed transition-colors"
        >
          {saving ? t("جارٍ الحفظ…", "Saving…") : t("حفظ العقد والإجازات ✓", "Save Contract & Leave ✓")}
        </button>
      </div>
    </div>
  );
}
