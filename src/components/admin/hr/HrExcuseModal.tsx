"use client";

import { useMemo, useState } from "react";
import ModalPortal from "@/components/admin/ui/ModalPortal";
import { excuseWorkerAbsence } from "@/lib/admin/hrSettings";
import { effectiveLeaveDaysForRequest } from "@/lib/admin/hrPolicy2026";
import type { HolidayItem, HrSettings } from "@/lib/admin/hrReports";
import { logActivity } from "@/lib/admin/activity";
import { toast } from "@/lib/admin/feedback";
import { auth, db } from "@/lib/firebase";
import { sendExpoPushToWorkers } from "@/lib/chatNotifications";
import { notifyAdmins } from "@/lib/adminNotifications";
import { useHrLang } from "@/lib/admin/hrI18n";

export type ExcuseModalKind = "annual" | "sick" | "casual" | "official" | "unpaid" | "overtime";

interface Props {
  worker: { id: string; firstName?: string; lastName?: string; email?: string; department?: string };
  date: string; // YYYY-MM-DD
  defaultKind?: ExcuseModalKind;
  settings?: HrSettings;
  holidays?: HolidayItem[];
  adminEmail?: string;
  onClose: () => void;
  onExcused?: () => void;
}

const GRANT_TYPES: Array<{
  id: ExcuseModalKind;
  ar: string;
  en: string;
  descAr: string;
  descEn: string;
}> = [
  {
    id: "annual",
    ar: "إجازة سنوية",
    en: "Annual Leave",
    descAr: "تُخصم من رصيد الإجازة السنوية بدون خصم راتب",
    descEn: "Paid statutory leave deducted from balance",
  },
  {
    id: "sick",
    ar: "إجازة مرضية",
    en: "Sick Leave",
    descAr: "عذر مرضي / شهادة طبية بدون خصم",
    descEn: "Medical excuse with zero absence penalty",
  },
  {
    id: "casual",
    ar: "إجازة عارضة",
    en: "Emergency / Casual",
    descAr: "ظرف طارئ معتمد",
    descEn: "Approved urgent leave",
  },
  {
    id: "official",
    ar: "مأمورية / إذن إداري",
    en: "Official Mission / Excuse",
    descAr: "عمل خارجي أو إعفاء غياب بدون خصم رصيد",
    descEn: "Excused workday with no leave deduction",
  },
  {
    id: "unpaid",
    ar: "إجازة بدون مرتب",
    en: "Approved Unpaid Leave",
    descAr: "خصم يوم عادي 1x بدل جزاء الغياب 2x",
    descEn: "Normal 1x deduction instead of 2x absence penalty",
  },
  {
    id: "overtime",
    ar: "اعتماد ساعات إضافية (OT)",
    en: "Approved Overtime Credit",
    descAr: "إضافة دقائق/ساعات إضافية معتمدة لليوم المحدد",
    descEn: "Credit approved OT minutes for the selected date",
  },
];

export default function HrExcuseModal({
  worker,
  date,
  defaultKind = "annual",
  settings,
  holidays = [],
  adminEmail,
  onClose,
  onExcused,
}: Props) {
  const { dir, isAr, t } = useHrLang();
  const [leaveType, setLeaveType] = useState<ExcuseModalKind>(defaultKind);
  const [startDate, setStartDate] = useState(date);
  const [endDate, setEndDate] = useState(date);
  const [overtimeMinutes, setOvertimeMinutes] = useState<number>(60);
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);

  const workerFullName = `${worker.firstName || ""} ${worker.lastName || ""}`.trim() || "Worker";
  const isOt = leaveType === "overtime";

  const workingDaysCount = useMemo(() => {
    if (isOt || !startDate) return 0;
    const effEnd = endDate && endDate >= startDate ? endDate : startDate;
    return effectiveLeaveDaysForRequest(
      {
        exceptionDate: startDate,
        endDate: effEnd,
      },
      settings?.weekendDays || [5, 6],
      holidays,
    );
  }, [isOt, startDate, endDate, settings?.weekendDays, holidays]);

  const handleExcuse = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!startDate) {
      toast.warning(t("اختر التاريخ أولاً", "Select a start date first"));
      return;
    }
    if (!isOt && workingDaysCount <= 0) {
      toast.warning(
        t("التاريخ المختار عطلة أسبوعية أو رسمية بالكامل", "Selected dates fall entirely on weekend/holiday"),
      );
      return;
    }
    if (!reason.trim()) {
      toast.warning(t("يرجى كتابة السبب أو الملاحظة", "Please provide a brief reason or note"));
      return;
    }

    setSaving(true);
    try {
      const effEnd = !isOt && endDate && endDate >= startDate ? endDate : undefined;
      await excuseWorkerAbsence({
        workerId: worker.id,
        workerName: workerFullName,
        workerEmail: worker.email,
        date: startDate,
        endDate: effEnd,
        leaveType,
        overtimeMinutes: isOt ? overtimeMinutes : undefined,
        weekendDays: settings?.weekendDays || [5, 6],
        holidays,
        reason: reason.trim(),
        adminEmail,
      });

      const rangeText = effEnd && effEnd !== startDate ? `${startDate} → ${effEnd}` : startDate;
      void sendExpoPushToWorkers(db, {
        recipientUids: [worker.id],
        title: isOt
          ? `Approved Overtime (${overtimeMinutes}m) ✓`
          : `Leave / Excuse Approved (${leaveType.toUpperCase()}) ✓`,
        body: isOt
          ? `HR credited ${overtimeMinutes}m approved overtime on ${startDate}: ${reason.trim()}`
          : `Your ${leaveType} (${rangeText}) was approved by HR: ${reason.trim()}`,
        tab: "exceptions",
      }).catch(() => {});

      void notifyAdmins(db, {
        targetRoles: ["super_admin", "hr_admin"],
        category: "hr",
        eventType: isOt ? "overtime_credited" : "absence_excused",
        title: isOt
          ? `⚡ Overtime Credited: ${workerFullName}`
          : `✅ Leave / Excuse Granted: ${workerFullName}`,
        body: isOt
          ? `${workerFullName} +${overtimeMinutes}m OT on ${startDate}: ${reason.trim()}`
          : `${workerFullName} (${leaveType}, ${rangeText} · ${workingDaysCount}d): ${reason.trim()}`,
        href: "/admin/hr?tab=overview",
        actorUid: auth.currentUser?.uid,
        actorName: adminEmail || auth.currentUser?.email || "HR",
      });

      void logActivity({
        action: "updated",
        entity: "hr",
        entityId: worker.id,
        label: isOt
          ? `Credited ${overtimeMinutes}m OT to ${workerFullName} (${startDate})`
          : `Granted ${leaveType} (${rangeText} · ${workingDaysCount}d) to ${workerFullName}`,
        detail: reason.trim(),
      });

      toast.success(
        isOt
          ? t(`تم اعتماد ${overtimeMinutes} دقيقة إضافي لـ ${workerFullName}`, `Credited ${overtimeMinutes}m overtime for ${workerFullName}`)
          : t(`تم اعتماد ${workingDaysCount} يوم (${leaveType}) لـ ${workerFullName}`, `Granted ${workingDaysCount}d (${leaveType}) for ${workerFullName}`),
      );
      onExcused?.();
      onClose();
    } catch (err) {
      toast.error(t("تعذر الحفظ", "Failed to save record"), {
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setSaving(false);
    }
  };

  return (
    <ModalPortal onClose={onClose}>
      <div
        className="fixed inset-0 z-[130] bg-zinc-950/60 backdrop-blur-sm flex items-center justify-center p-4 overflow-y-auto animate-fade-in"
        onClick={onClose}
      >
        <div
          dir={dir}
          role="dialog"
          aria-modal="true"
          aria-labelledby="excuse-absence-modal-title"
          className="ui-card shadow-2xl w-full max-w-xl max-h-[92vh] overflow-y-auto p-6 animate-scale-in text-zinc-950 dark:text-zinc-100"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="flex items-start justify-between pb-3 border-b border-zinc-200 dark:border-zinc-800 mb-4">
            <div>
              <span className="text-[10px] font-semibold uppercase tracking-widest text-emerald-700 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 px-2.5 py-0.5 rounded-full">
                {t("منح إجازة / عذر / إضافي", "HR GRANT & EXCUSE")}
              </span>
              <h3 id="excuse-absence-modal-title" className="text-lg font-bold tracking-tight text-zinc-950 dark:text-white mt-1.5">
                {workerFullName}
              </h3>
              <p className="text-xs text-zinc-500 dark:text-zinc-400">
                {t("اعتماد إجازة ليوم أو فترة، عذر غياب سابق، أو ساعات إضافية مباشرة.", "Grant single/multi-day leave, backfill past absence excuses, or credit overtime.")}
              </p>
            </div>
            <button
              type="button"
              aria-label="Close"
              onClick={onClose}
              className="h-8 w-8 rounded-lg flex items-center justify-center text-zinc-400 hover:text-zinc-700 hover:bg-zinc-100 dark:hover:bg-zinc-800 cursor-pointer"
            >
              &times;
            </button>
          </div>

          <form onSubmit={handleExcuse} className="space-y-4 text-xs">
            <div>
              <label className="block font-semibold uppercase text-zinc-700 dark:text-zinc-300 mb-1.5">
                {t("النوع *", "Category *")}
              </label>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                {GRANT_TYPES.map((lt) => (
                  <button
                    key={lt.id}
                    type="button"
                    onClick={() => setLeaveType(lt.id)}
                    className={`p-2.5 rounded-xl border text-start flex items-start justify-between gap-2 cursor-pointer transition-all ${
                      leaveType === lt.id
                        ? lt.id === "overtime"
                          ? "border-violet-500 bg-violet-50 dark:bg-violet-950/40 text-violet-900 dark:text-violet-200 ring-2 ring-violet-500/20 font-semibold"
                          : "border-emerald-500 bg-emerald-50 dark:bg-emerald-950/40 text-emerald-900 dark:text-emerald-200 ring-2 ring-emerald-500/20 font-semibold"
                        : "border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-800 hover:bg-zinc-50"
                    }`}
                  >
                    <div>
                      <div className="text-xs font-semibold">{isAr ? lt.ar : lt.en}</div>
                      <div className="text-[10px] text-zinc-500 mt-0.5">{isAr ? lt.descAr : lt.descEn}</div>
                    </div>
                    <span className="shrink-0">{leaveType === lt.id ? "✓" : ""}</span>
                  </button>
                ))}
              </div>
            </div>

            {isOt ? (
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 p-3 rounded-xl bg-violet-50/50 dark:bg-violet-950/20 border border-violet-200/80 dark:border-violet-800/60">
                <label className="block">
                  <span className="font-semibold text-zinc-700 dark:text-zinc-300">{t("تاريخ الإضافي", "Overtime Date")}</span>
                  <input
                    type="date"
                    required
                    value={startDate}
                    onChange={(e) => setStartDate(e.target.value)}
                    className="mt-1 w-full brutal-input px-2.5 py-1.5 font-code"
                  />
                </label>
                <div>
                  <span className="block font-semibold text-zinc-700 dark:text-zinc-300">{t("المدة المعتمدة (دقائق)", "Approved OT (Minutes)")}</span>
                  <div className="mt-1 flex items-center gap-1.5">
                    <input
                      type="number"
                      min={15}
                      step={15}
                      value={overtimeMinutes}
                      onChange={(e) => setOvertimeMinutes(Math.max(15, Number(e.target.value) || 60))}
                      className="w-24 brutal-input px-2.5 py-1.5 font-code font-bold"
                    />
                    {[60, 120, 180].map((m) => (
                      <button
                        key={m}
                        type="button"
                        onClick={() => setOvertimeMinutes(m)}
                        className={`px-2 py-1 rounded-lg border text-[10.5px] font-semibold cursor-pointer ${
                          overtimeMinutes === m
                            ? "border-violet-600 bg-violet-600 text-white"
                            : "border-zinc-200 bg-white text-zinc-700"
                        }`}
                      >
                        {m / 60}h
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 p-3 rounded-xl bg-zinc-50/80 dark:bg-zinc-800/40 border border-zinc-200/80 dark:border-zinc-700">
                <label className="block">
                  <span className="font-semibold text-zinc-700 dark:text-zinc-300">{t("من تاريخ", "From Date")}</span>
                  <input
                    type="date"
                    required
                    value={startDate}
                    onChange={(e) => {
                      const val = e.target.value;
                      setStartDate(val);
                      if (!endDate || endDate < val) setEndDate(val);
                    }}
                    className="mt-1 w-full brutal-input px-2.5 py-1.5 font-code"
                  />
                </label>
                <label className="block">
                  <span className="font-semibold text-zinc-700 dark:text-zinc-300">{t("إلى تاريخ", "To Date")}</span>
                  <input
                    type="date"
                    value={endDate}
                    min={startDate}
                    onChange={(e) => setEndDate(e.target.value)}
                    className="mt-1 w-full brutal-input px-2.5 py-1.5 font-code"
                  />
                </label>
                <div className="flex flex-col justify-center rounded-xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-700 px-3 py-2 text-center">
                  <span className="text-[10px] text-zinc-400 uppercase font-semibold">{t("أيام العمل", "Workdays")}</span>
                  <strong className="font-code text-base text-emerald-700 dark:text-emerald-400">
                    {workingDaysCount} {t("يوم", "d")}
                  </strong>
                </div>
              </div>
            )}

            <div>
              <label className="block font-semibold uppercase text-zinc-700 dark:text-zinc-300 mb-1.5">
                {t("السبب والملاحظات *", "Reason & Note *")}
              </label>
              <textarea
                required
                rows={2}
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                placeholder={
                  isOt
                    ? t("مثال: تسليم حملة مستعجلة أو تصوير خارج ساعات العمل...", "e.g. Urgent client launch support after shift hours...")
                    : t("مثال: إجازة سنوية معتمدة أو ظرف طبي طارئ...", "e.g. Approved medical visit or scheduled annual leave...")
                }
                className="w-full brutal-input px-3 py-2 resize-none"
              />
            </div>

            <div className="flex justify-end gap-2 pt-2 border-t border-zinc-200 dark:border-zinc-800">
              <button
                type="button"
                onClick={onClose}
                className="brutal-btn-outline px-4 py-2 text-xs cursor-pointer"
              >
                {t("إلغاء", "Cancel")}
              </button>
              <button
                type="submit"
                disabled={saving || (!isOt && workingDaysCount <= 0)}
                className="px-5 py-2 bg-emerald-600 hover:bg-emerald-700 text-white font-semibold text-xs rounded-lg shadow-xs cursor-pointer disabled:opacity-50 transition-colors"
              >
                {saving
                  ? t("جارٍ الحفظ…", "Saving…")
                  : isOt
                    ? t(`اعتماد ${overtimeMinutes}د إضافي`, `Credit ${overtimeMinutes}m Overtime`)
                    : t(`اعتماد (${workingDaysCount} يوم)`, `Approve & Save (${workingDaysCount}d)`)}
              </button>
            </div>
          </form>
        </div>
      </div>
    </ModalPortal>
  );
}
