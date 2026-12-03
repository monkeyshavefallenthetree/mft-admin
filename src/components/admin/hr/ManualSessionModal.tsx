"use client";

import { useState } from "react";
import ModalPortal from "@/components/admin/ui/ModalPortal";
import { upsertManualWorkSession } from "@/lib/admin/hrSettings";
import type { HrSettings } from "@/lib/admin/hrReports";
import { cairoParts, cairoYmd } from "@/lib/admin/cairoTime";
import { logActivity } from "@/lib/admin/activity";
import { toast } from "@/lib/admin/feedback";
import { useHrLang } from "@/lib/admin/hrI18n";

export interface ManualSessionTarget {
  id?: string;
  date?: string;
  loginTime?: { toDate?: () => Date } | Date | null;
  startTime?: { toDate?: () => Date } | Date | null;
  logoutTime?: { toDate?: () => Date } | Date | null;
  endTime?: { toDate?: () => Date } | Date | null;
  overtimeMinutes?: number;
  shiftNote?: string | null;
  isActive?: boolean;
}

interface Props {
  worker: {
    id: string;
    firstName?: string;
    lastName?: string;
    email?: string;
    department?: string;
    role?: string;
    expectedHours?: number;
  };
  existingSession?: ManualSessionTarget | null;
  defaultDate?: string;
  settings?: HrSettings;
  adminEmail?: string;
  onClose: () => void;
  onSaved?: () => void;
}

function toDateObj(v: unknown): Date | null {
  if (!v) return null;
  if (v instanceof Date) return v;
  if (typeof (v as { toDate?: () => Date }).toDate === "function") {
    return (v as { toDate: () => Date }).toDate();
  }
  return null;
}

function dateToCairoHm(v: unknown, fallback: string): string {
  const d = toDateObj(v);
  if (!d) return fallback;
  const p = cairoParts(d);
  return `${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}`;
}

export default function ManualSessionModal({
  worker,
  existingSession,
  defaultDate,
  settings,
  adminEmail,
  onClose,
  onSaved,
}: Props) {
  const { dir, t } = useHrLang();
  const fullName = `${worker.firstName || ""} ${worker.lastName || ""}`.trim() || worker.email || "Worker";
  const initialDate = existingSession?.date || defaultDate || cairoYmd();
  const todayCairo = cairoYmd();
  const initialInHm = dateToCairoHm(existingSession?.startTime ?? existingSession?.loginTime, "10:00");
  const initialHasOut = Boolean(toDateObj(existingSession?.endTime ?? existingSession?.logoutTime));
  const initialOutHm = dateToCairoHm(existingSession?.endTime ?? existingSession?.logoutTime, "18:00");

  const [date, setDate] = useState(initialDate);
  const [clockInHm, setClockInHm] = useState(initialInHm);
  // Keep "still clocked in" checked only when editing today's live active shift; past stale unclosed shifts open ready to close.
  const [stillActive, setStillActive] = useState(
    existingSession ? !initialHasOut && initialDate === todayCairo : false,
  );
  const [clockOutHm, setClockOutHm] = useState(initialOutHm);
  const [overtimeMinutes, setOvertimeMinutes] = useState<number>(existingSession?.overtimeMinutes ?? 0);
  const [note, setNote] = useState(existingSession?.shiftNote ?? "");
  const [saving, setSaving] = useState(false);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!date || !clockInHm) return;
    setSaving(true);
    try {
      await upsertManualWorkSession({
        sessionIdOverride: existingSession?.id,
        workerId: worker.id,
        workerName: fullName,
        workerEmail: worker.email,
        department: worker.department,
        role: worker.role,
        date,
        clockInHm,
        clockOutHm: stillActive ? null : clockOutHm,
        standardHours: worker.expectedHours || settings?.standardHours || 8,
        overtimeMinutes,
        shiftStartTime: settings?.shiftStartTime || "10:00",
        gracePeriodMinutes: settings?.gracePeriodMinutes ?? 60,
        note: note.trim() || undefined,
        adminEmail,
      });
      void logActivity({
        action: "updated",
        entity: "hr",
        entityId: worker.id,
        label: `${existingSession ? "Edited" : "Logged manual"} shift for ${fullName} on ${date} (${clockInHm} - ${stillActive ? "active" : clockOutHm})`,
      });
      toast.success(t(`تم حفظ حضور ${fullName} (${date})`, `Saved attendance session for ${fullName} (${date})`));
      onSaved?.();
      onClose();
    } catch (err) {
      toast.error(t("تعذر حفظ سجل الحضور", "Failed to save work session"), {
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
          aria-labelledby="manual-session-modal-title"
          className="ui-card shadow-2xl w-full max-w-md p-6 animate-scale-in text-zinc-950 dark:text-zinc-100"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="flex items-start justify-between pb-3 border-b border-zinc-200 dark:border-zinc-800 mb-4">
            <div>
              <span className="text-[10px] font-semibold uppercase tracking-widest text-indigo-700 bg-indigo-50 border border-indigo-200 px-2.5 py-0.5 rounded-full">
                {existingSession ? t("تعديل شيفت مسجل", "EDIT WORK SESSION") : t("تسجيل حضور يدوي", "MANUAL ATTENDANCE")}
              </span>
              <h3 id="manual-session-modal-title" className="text-lg font-bold tracking-tight text-zinc-950 dark:text-white mt-1.5">
                {fullName}
              </h3>
              <p className="text-xs text-zinc-500">
                {t("بتوقيت القاهرة — يُستخدم فوراً في حساب ساعات الشيفت والراتب.", "Africa/Cairo wall-clock time — reflected immediately in attendance & payroll.")}
              </p>
            </div>
            <button
              type="button"
              aria-label="Close"
              onClick={onClose}
              className="h-8 w-8 rounded-lg flex items-center justify-center text-zinc-400 hover:text-zinc-700 hover:bg-zinc-100 cursor-pointer"
            >
              &times;
            </button>
          </div>

          <form onSubmit={handleSubmit} className="space-y-3.5 text-xs">
            <label className="block">
              <span className="font-semibold text-zinc-700 dark:text-zinc-300">{t("تاريخ الشيفت", "Session Date")}</span>
              <input
                type="date"
                required
                disabled={Boolean(existingSession?.id)}
                value={date}
                onChange={(e) => setDate(e.target.value)}
                className="mt-1 w-full brutal-input px-3 py-1.5 font-code disabled:opacity-60"
              />
            </label>

            <div className="grid grid-cols-2 gap-3">
              <label className="block">
                <span className="font-semibold text-zinc-700 dark:text-zinc-300">{t("وقت الحضور (In)", "Clock-In Time")}</span>
                <input
                  type="time"
                  required
                  value={clockInHm}
                  onChange={(e) => setClockInHm(e.target.value)}
                  className="mt-1 w-full brutal-input px-3 py-1.5 font-code"
                />
              </label>

              <label className="block">
                <span className="font-semibold text-zinc-700 dark:text-zinc-300">{t("وقت الانصراف (Out)", "Clock-Out Time")}</span>
                <input
                  type="time"
                  disabled={stillActive}
                  required={!stillActive}
                  value={clockOutHm}
                  onChange={(e) => setClockOutHm(e.target.value)}
                  className="mt-1 w-full brutal-input px-3 py-1.5 font-code disabled:opacity-45"
                />
              </label>
            </div>

            <label className="flex items-center gap-2 rounded-xl border border-zinc-200 dark:border-zinc-700 bg-zinc-50/70 dark:bg-zinc-800/50 px-3 py-2 cursor-pointer">
              <input
                type="checkbox"
                className="mft-check"
                checked={stillActive}
                onChange={(e) => setStillActive(e.target.checked)}
              />
              <span className="font-medium text-zinc-700 dark:text-zinc-300">
                {t("الموظف ما زال في الشيفت الآن (بدون وقت انصراف)", "Shift is still active (no clock-out yet)")}
              </span>
            </label>

            <label className="block">
              <span className="font-semibold text-zinc-700 dark:text-zinc-300">{t("ساعات إضافية معتمدة (دقيقة)", "Approved Overtime (minutes)")}</span>
              <input
                type="number"
                min={0}
                step={15}
                value={overtimeMinutes}
                onChange={(e) => setOvertimeMinutes(Math.max(0, Number(e.target.value) || 0))}
                className="mt-1 w-full brutal-input px-3 py-1.5 font-code"
              />
            </label>

            <label className="block">
              <span className="font-semibold text-zinc-700 dark:text-zinc-300">{t("ملاحظة إدارية (اختياري)", "Admin Note (optional)")}</span>
              <input
                type="text"
                value={note}
                onChange={(e) => setNote(e.target.value)}
                placeholder={t("مثال: نسي تسجيل الحضور الصباحي / عمل من موقع عميل", "e.g. Forgot morning punch / client site work")}
                className="mt-1 w-full brutal-input px-3 py-1.5"
              />
            </label>

            <div className="flex justify-end gap-2 pt-2 border-t border-zinc-200 dark:border-zinc-800">
              <button type="button" onClick={onClose} className="brutal-btn-outline px-4 py-2 text-xs cursor-pointer">
                {t("إلغاء", "Cancel")}
              </button>
              <button
                type="submit"
                disabled={saving}
                className="px-4 py-2 bg-zinc-900 hover:bg-red-600 text-white font-semibold text-xs rounded-lg cursor-pointer disabled:opacity-50 transition-colors"
              >
                {saving ? t("جارٍ الحفظ…", "Saving…") : t("حفظ سجل الحضور ✓", "Save Session ✓")}
              </button>
            </div>
          </form>
        </div>
      </div>
    </ModalPortal>
  );
}
