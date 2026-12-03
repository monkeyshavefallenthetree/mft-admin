"use client";

import { useMemo, useState } from "react";
import type { Firestore } from "firebase/firestore";
import {
  addWorkingLeaveDaysYmd,
  countWorkingLeaveDaysInRange,
  remainingQuota,
  toArabicDigits,
  validateLeaveRequest,
  validatePermissionRequest,
  type CycleUsage,
  type LeaveAccrualResult,
  type PermissionLedgerEntry,
  type Policy2026Config,
} from "@/lib/admin/hrPolicy2026";
import type { HolidayItem, HrSettings, PayrollAdjustment } from "@/lib/admin/hrReports";
import { toast } from "@/lib/admin/feedback";
import type { StaffShiftRole } from "@/lib/admin/staffShiftLifecycle";
import {
  computeStaffDailyPermissionCtx,
  isLeaveExceptionType,
  isPermissionExceptionType,
  STAFF_EXCEPTION_META,
  STAFF_REQUEST_FORM_TYPES,
  submitStaffExceptionRequest,
  type PayrollCycleYmdRange,
  type StaffExceptionRecord,
  type StaffExceptionType,
  type StaffWorkerProfile,
} from "@/lib/admin/staffSelfService";

type HistoryFilter = "all" | "pending" | "approved" | "rejected";

const STATUS_BADGE: Record<string, { label: string; cls: string }> = {
  pending: { label: "قيد الانتظار · Pending", cls: "border-amber-200 bg-amber-50 text-amber-800" },
  approved: { label: "معتمد · Approved", cls: "border-emerald-200 bg-emerald-50 text-emerald-800" },
  rejected: { label: "مرفوض · Rejected", cls: "border-red-200 bg-red-50 text-red-700" },
};

const DURATION_PRESETS: { mins: number; label: string }[] = [
  { mins: 30, label: "30 د (نصف ساعة)" },
  { mins: 45, label: "45 د" },
  { mins: 60, label: "60 د (ساعة)" },
  { mins: 75, label: "75 د" },
  { mins: 90, label: "90 د (ساعة ونصف)" },
  { mins: 105, label: "105 د" },
  { mins: 120, label: "120 د (ساعتان)" },
];

export default function StaffRequestsPanel({
  db,
  uid,
  workerName,
  workerEmail,
  staffRole,
  todayCairoYmd,
  cycleRange,
  hrSettings,
  holidays,
  policyCfg,
  usage,
  leaveAccrual,
  ledger,
  exceptions,
  adjustments,
  workerProfile,
  initialType,
}: {
  db: Firestore;
  uid: string;
  workerName: string;
  workerEmail: string;
  staffRole: StaffShiftRole;
  todayCairoYmd: string;
  cycleRange: PayrollCycleYmdRange;
  hrSettings: HrSettings;
  holidays: HolidayItem[];
  policyCfg: Policy2026Config;
  usage: CycleUsage;
  leaveAccrual: LeaveAccrualResult | null;
  ledger: PermissionLedgerEntry[];
  exceptions: StaffExceptionRecord[];
  adjustments: PayrollAdjustment[];
  workerProfile: StaffWorkerProfile | null;
  initialType?: Exclude<StaffExceptionType, "external_mission">;
}) {
  const weekendDays = useMemo(() => hrSettings.weekendDays || [5, 6], [hrSettings.weekendDays]);

  const defaultWorkDate = useMemo(() => {
    const sum = countWorkingLeaveDaysInRange(todayCairoYmd, todayCairoYmd, weekendDays, holidays);
    return sum.workingDays > 0
      ? todayCairoYmd
      : addWorkingLeaveDaysYmd(todayCairoYmd, 1, weekendDays, holidays);
  }, [todayCairoYmd, weekendDays, holidays]);

  const [exceptionType, setExceptionType] = useState<Exclude<StaffExceptionType, "external_mission">>(
    () => initialType ?? "advance_late",
  );
  const [singleDate, setSingleDate] = useState(todayCairoYmd);
  const [leaveStartDate, setLeaveStartDate] = useState(defaultWorkDate);
  const [leaveEndDate, setLeaveEndDate] = useState(defaultWorkDate);
  const [halfDay, setHalfDay] = useState(false);
  const [minutesInput, setMinutesInput] = useState(30);
  const [requestedAmount, setRequestedAmount] = useState("500");
  const [supportingEvidence, setSupportingEvidence] = useState("");
  const [reason, setReason] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [historyFilter, setHistoryFilter] = useState<HistoryFilter>("all");

  const isPerm = isPermissionExceptionType(exceptionType);
  const isLeave = isLeaveExceptionType(exceptionType);

  const dailyCtx = useMemo(
    () =>
      computeStaffDailyPermissionCtx(
        singleDate,
        exceptionType,
        ledger,
        exceptions,
        cycleRange,
        policyCfg,
        todayCairoYmd,
      ),
    [singleDate, exceptionType, ledger, exceptions, cycleRange, policyCfg, todayCairoYmd],
  );

  const permVerdict = useMemo(
    () =>
      isPerm ? validatePermissionRequest(minutesInput, usage, policyCfg, dailyCtx) : null,
    [isPerm, minutesInput, usage, policyCfg, dailyCtx],
  );

  const permRem = remainingQuota(usage, policyCfg);

  const leaveSummary = useMemo(
    () =>
      isLeave
        ? countWorkingLeaveDaysInRange(
            leaveStartDate,
            leaveEndDate || leaveStartDate,
            weekendDays,
            holidays,
          )
        : null,
    [isLeave, leaveStartDate, leaveEndDate, weekendDays, holidays],
  );

  const effectiveLeaveDays = useMemo(() => {
    if (!leaveSummary) return 0;
    if (leaveSummary.workingDays === 0) return 0;
    if (leaveStartDate === (leaveEndDate || leaveStartDate) && halfDay) return 0.5;
    return leaveSummary.workingDays;
  }, [leaveSummary, leaveStartDate, leaveEndDate, halfDay]);

  const leaveBalanceVerdict = useMemo(() => {
    if ((exceptionType !== "annual_leave" && exceptionType !== "emergency_leave") || !leaveAccrual) {
      return null;
    }
    return validateLeaveRequest(leaveAccrual, effectiveLeaveDays);
  }, [exceptionType, leaveAccrual, effectiveLeaveDays]);

  const myNonMissionExceptions = useMemo(
    () => exceptions.filter((e) => e.type !== "external_mission"),
    [exceptions],
  );

  const filteredHistory = useMemo(() => {
    if (historyFilter === "all") return myNonMissionExceptions;
    return myNonMissionExceptions.filter((e) => (e.status || "pending") === historyFilter);
  }, [myNonMissionExceptions, historyFilter]);

  const handleSelectType = (val: Exclude<StaffExceptionType, "external_mission">) => {
    setExceptionType(val);
    if (isLeaveExceptionType(val)) {
      const sum = countWorkingLeaveDaysInRange(
        leaveStartDate,
        leaveEndDate || leaveStartDate,
        weekendDays,
        holidays,
      );
      if (sum.workingDays === 0) {
        const nextDay = addWorkingLeaveDaysYmd(todayCairoYmd, 1, weekendDays, holidays);
        setLeaveStartDate(nextDay);
        setLeaveEndDate(nextDay);
      }
      setHalfDay(false);
    } else if (val === "overtime") {
      setMinutesInput(60);
    } else if (val === "advance_late" || val === "early_permission") {
      setMinutesInput(30);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    try {
      await submitStaffExceptionRequest(db, {
        workerId: uid,
        workerName,
        workerEmail,
        staffRole,
        type: exceptionType,
        exceptionDate: isLeave ? leaveStartDate : singleDate,
        endDate: isLeave ? leaveEndDate || leaveStartDate : null,
        lateMinutes:
          isPerm || exceptionType === "late" || exceptionType === "overtime"
            ? minutesInput
            : null,
        leaveDays: isLeave ? effectiveLeaveDays : null,
        requestedAmount:
          exceptionType === "advance_request" ? Number(requestedAmount) : null,
        supportingEvidence: supportingEvidence.trim() || null,
        reason,
        todayCairoYmd,
        cycleRange,
        ledger,
        existingExceptions: exceptions,
        adjustments,
        workerProfile,
        weekendDays,
        holidays,
        cfg: policyCfg,
        policyEffectiveFrom: hrSettings.policy2026EffectiveFrom,
      });

      const meta = STAFF_EXCEPTION_META[exceptionType];
      toast.success(`تم إرسال طلب ${meta.ar} بنجاح ⏳`, {
        description:
          staffRole === "hr_admin"
            ? "تم توجيه الطلب للمراجعة والاعتماد من السوبر أدمن."
            : "تم توجيه الطلب إلى الـ HR والإدارة للمراجعة والاعتماد.",
      });
      setReason("");
      setSupportingEvidence("");
      setHalfDay(false);
    } catch (err) {
      toast.error("تعذر إرسال الطلب", {
        description: err instanceof Error ? err.message : undefined,
      });
    } finally {
      setSubmitting(false);
    }
  };

  const submitBlocked =
    submitting ||
    !reason.trim() ||
    Boolean(isPerm && permVerdict && !permVerdict.ok) ||
    Boolean(isLeave && (effectiveLeaveDays <= 0 || leaveEndDate < leaveStartDate)) ||
    Boolean(leaveBalanceVerdict && !leaveBalanceVerdict.ok);

  return (
    <div className="grid grid-cols-1 gap-5 lg:grid-cols-12" dir="rtl">
      {/* Submission Form */}
      <form
        onSubmit={(e) => void handleSubmit(e)}
        className="ui-card space-y-4 p-5 lg:col-span-6"
        id="staff-requests-form"
      >
        <div className="border-b border-zinc-100 pb-3">
          <h3 className="text-base font-bold text-zinc-900">تقديم طلب جديد · Submit HR Request</h3>
          <p className="mt-0.5 text-xs text-zinc-500">
            أذونات شهرية، إجازات (سنوية / مرضية / عارضة / بدون مرتب)، عمل إضافي، أعذار، أو سلفة.
          </p>
        </div>

        {/* Type Picker */}
        <div>
          <label className="mb-2 block text-xs font-semibold text-zinc-700">نوع الطلب *</label>
          <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="نوع الطلب">
            {STAFF_REQUEST_FORM_TYPES.map((t) => {
              const meta = STAFF_EXCEPTION_META[t];
              const active = exceptionType === t;
              return (
                <button
                  key={t}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  onClick={() => handleSelectType(t)}
                  className={`flex flex-col items-start rounded-xl border p-2.5 text-right transition-all cursor-pointer ${
                    active
                      ? "border-red-500 bg-red-50 text-red-800 ring-2 ring-red-500/15"
                      : "border-zinc-200 bg-white text-zinc-700 hover:bg-zinc-50"
                  }`}
                >
                  <span className="text-xs font-bold">{meta.ar}</span>
                  <span className="text-[10px] text-zinc-500" dir="ltr">
                    {meta.en}
                  </span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Dynamic Inputs per Request Type */}
        {isPerm && (
          <div className="space-y-3 rounded-2xl border border-indigo-200 bg-indigo-50/50 p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="text-xs font-extrabold text-indigo-950">
                ⏱️ {STAFF_EXCEPTION_META[exceptionType].ar}
              </span>
              <span className="rounded-lg bg-white px-2.5 py-1 text-[11px] font-bold text-indigo-800 shadow-2xs">
                المتبقي: {toArabicDigits(permRem.count)} إذن · {toArabicDigits(permRem.minutes)} د شهرياً
              </span>
            </div>

            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-xs font-semibold text-zinc-700" htmlFor="perm-date">
                  التاريخ *
                </label>
                <input
                  id="perm-date"
                  type="date"
                  value={singleDate}
                  onChange={(e) => setSingleDate(e.target.value)}
                  className="brutal-input"
                  dir="ltr"
                />
              </div>
              <div className="flex items-end">
                <div
                  className={`w-full rounded-xl px-3 py-2 text-[11px] font-bold ${
                    permVerdict && permVerdict.remainingDailyMinutes >= policyCfg.permissionMinMinutes && !dailyCtx.sameKindAlreadyBooked
                      ? "bg-white text-emerald-800"
                      : "bg-red-100 text-red-800"
                  }`}
                >
                  المتاح يوم {singleDate}: {toArabicDigits(permVerdict?.remainingDailyMinutes ?? 120)} دقيقة
                </div>
              </div>
            </div>

            <div>
              <span className="mb-1.5 block text-xs font-semibold text-zinc-700">مدة الإذن المطلوبة *</span>
              <div className="flex flex-wrap gap-1.5">
                {DURATION_PRESETS.map((opt) => {
                  const maxAllowed = Math.min(
                    policyCfg.permissionMaxSingleMinutes,
                    permVerdict?.remainingDailyMinutes ?? policyCfg.permissionMaxSingleMinutes,
                    permRem.minutes || 0,
                  );
                  const disabled = opt.mins > maxAllowed || permRem.count <= 0 || dailyCtx.sameKindAlreadyBooked;
                  const selected = minutesInput === opt.mins;
                  return (
                    <button
                      key={opt.mins}
                      type="button"
                      disabled={disabled}
                      onClick={() => setMinutesInput(opt.mins)}
                      className={`rounded-lg border px-2.5 py-1.5 text-[11px] font-bold transition-colors ${
                        disabled
                          ? "cursor-not-allowed border-zinc-200 bg-zinc-100 text-zinc-400"
                          : selected
                            ? "cursor-pointer border-indigo-600 bg-indigo-600 text-white"
                            : "cursor-pointer border-indigo-200 bg-white text-indigo-800 hover:bg-indigo-50"
                      }`}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </div>

            {permVerdict && !permVerdict.ok && permVerdict.reasonAr && (
              <p className="rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-xs font-bold text-red-700">
                ⚠️ {permVerdict.reasonAr}
              </p>
            )}

            <ul className="space-y-0.5 rounded-xl bg-white/80 p-2.5 text-[11px] text-zinc-600">
              <li>• الحد الشهري: ٤ أذونات بحد أقصى ٢٤٠ دقيقة (٤ ساعات).</li>
              <li>• الحد اليومي للإذن: ٣٠ إلى ١٢٠ دقيقة (ساعتان) كحد أقصى في اليوم الواحد.</li>
              <li>• يُحجز الرصيد عند الإرسال ويُعاد تلقائياً إذا رُفض الطلب.</li>
            </ul>
          </div>
        )}

        {isLeave && (
          <div className="space-y-3 rounded-2xl border border-emerald-200 bg-emerald-50/40 p-3.5">
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-xs font-semibold text-zinc-700" htmlFor="leave-start">
                  من تاريخ *
                </label>
                <input
                  id="leave-start"
                  type="date"
                  value={leaveStartDate}
                  onChange={(e) => {
                    const next = e.target.value;
                    setLeaveStartDate(next);
                    if (!leaveEndDate || leaveEndDate < next) setLeaveEndDate(next);
                  }}
                  className="brutal-input"
                  dir="ltr"
                />
              </div>
              <div>
                <label className="mb-1 block text-xs font-semibold text-zinc-700" htmlFor="leave-end">
                  إلى تاريخ *
                </label>
                <input
                  id="leave-end"
                  type="date"
                  min={leaveStartDate}
                  value={leaveEndDate}
                  onChange={(e) => {
                    const next = e.target.value;
                    setLeaveEndDate(next);
                    if (next !== leaveStartDate) setHalfDay(false);
                  }}
                  className="brutal-input"
                  dir="ltr"
                />
              </div>
            </div>

            {leaveStartDate === leaveEndDate && leaveSummary && leaveSummary.workingDays > 0 && (
              <label className="inline-flex cursor-pointer items-center gap-2 rounded-lg border border-emerald-200 bg-white px-3 py-1.5 text-xs font-semibold text-zinc-700">
                <input
                  type="checkbox"
                  checked={halfDay}
                  onChange={(e) => setHalfDay(e.target.checked)}
                  className="h-4 w-4 accent-emerald-600"
                />
                <span>طلب نصف يوم إجازة فقط (0.5 يوم)</span>
              </label>
            )}

            {leaveSummary && (
              <div className="rounded-xl bg-white p-2.5 text-xs text-zinc-700">
                أيام العمل المحتسبة:{" "}
                <strong className="text-emerald-700">{toArabicDigits(effectiveLeaveDays)} يوم</strong>
                {leaveSummary.excludedDaysCount > 0 && (
                  <span className="text-zinc-500">
                    {" "}
                    (تم استبعاد {toArabicDigits(leaveSummary.excludedDaysCount)} يوم عطلة نهاية أسبوع/رسمية تلقائياً)
                  </span>
                )}
              </div>
            )}

            {leaveBalanceVerdict && !leaveBalanceVerdict.ok && (
              <p className="rounded-xl border border-red-200 bg-red-50 px-3 py-2 text-xs font-bold text-red-700">
                ⚠️ {leaveBalanceVerdict.reasonAr}
              </p>
            )}
          </div>
        )}

        {(exceptionType === "overtime" || exceptionType === "late" || exceptionType === "absent") && (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-xs font-semibold text-zinc-700" htmlFor="req-date">
                التاريخ *
              </label>
              <input
                id="req-date"
                type="date"
                value={singleDate}
                onChange={(e) => setSingleDate(e.target.value)}
                className="brutal-input"
                dir="ltr"
              />
            </div>
            {exceptionType !== "absent" && (
              <div>
                <label className="mb-1 block text-xs font-semibold text-zinc-700" htmlFor="req-mins">
                  {exceptionType === "overtime" ? "الدقائق الإضافية (15–360) *" : "دقائق التأخير (1–180) *"}
                </label>
                <input
                  id="req-mins"
                  type="number"
                  min={exceptionType === "overtime" ? 15 : 1}
                  max={exceptionType === "overtime" ? 360 : 180}
                  value={minutesInput}
                  onChange={(e) => setMinutesInput(Number(e.target.value) || 0)}
                  className="brutal-input font-code"
                  dir="ltr"
                />
              </div>
            )}
          </div>
        )}

        {exceptionType === "advance_request" && (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <label className="mb-1 block text-xs font-semibold text-zinc-700" htmlFor="adv-date">
                تاريخ الطلب *
              </label>
              <input
                id="adv-date"
                type="date"
                value={singleDate}
                onChange={(e) => setSingleDate(e.target.value)}
                className="brutal-input"
                dir="ltr"
              />
            </div>
            <div>
              <label className="mb-1 block text-xs font-semibold text-zinc-700" htmlFor="adv-amount">
                قيمة السلفة المطلوبة (ج.م) *
              </label>
              <input
                id="adv-amount"
                type="number"
                min={1}
                step="1"
                value={requestedAmount}
                onChange={(e) => setRequestedAmount(e.target.value)}
                className="brutal-input font-code"
                dir="ltr"
              />
            </div>
          </div>
        )}

        <div>
          <label className="mb-1 block text-xs font-semibold text-zinc-700" htmlFor="req-reason">
            السبب / التفاصيل *
          </label>
          <textarea
            id="req-reason"
            rows={3}
            required
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="اكتب توضيحاً مختصراً لمراجعة الـ HR والإدارة..."
            className="brutal-input resize-y"
          />
        </div>

        {(exceptionType === "sick_leave" || exceptionType === "late" || exceptionType === "absent") && (
          <div>
            <label className="mb-1 block text-xs font-semibold text-zinc-700" htmlFor="req-evidence">
              مرفق أو رابط داعم (اختياري)
            </label>
            <input
              id="req-evidence"
              type="text"
              value={supportingEvidence}
              onChange={(e) => setSupportingEvidence(e.target.value)}
              placeholder="رابط تقرير طبي أو ملاحظة إضافية..."
              className="brutal-input"
            />
          </div>
        )}

        <button
          type="submit"
          id="staff-request-submit"
          disabled={submitBlocked}
          className="brutal-btn w-full justify-center py-2.5 text-sm normal-case tracking-normal disabled:cursor-not-allowed disabled:opacity-50"
        >
          {submitting ? "جارٍ الإرسال..." : `إرسال ${STAFF_EXCEPTION_META[exceptionType].ar}`}
        </button>
      </form>

      {/* Request History */}
      <section className="ui-card flex flex-col overflow-hidden lg:col-span-6">
        <div className="border-b border-zinc-100 p-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-base font-bold text-zinc-900">سجل طلباتي · My Request History</h3>
              <p className="text-xs text-zinc-500">عرض طلباتك الشخصية فقط مع حالة الموافقة والردود.</p>
            </div>
            <span className="rounded-full bg-zinc-100 px-2.5 py-0.5 font-code text-xs font-bold text-zinc-700">
              {toArabicDigits(myNonMissionExceptions.length)}
            </span>
          </div>

          <div className="mt-3 flex flex-wrap gap-1.5">
            {(
              [
                ["all", "الكل"],
                ["pending", "قيد الانتظار"],
                ["approved", "معتمد"],
                ["rejected", "مرفوض"],
              ] as const
            ).map(([k, lbl]) => (
              <button
                key={k}
                type="button"
                onClick={() => setHistoryFilter(k)}
                className={`cursor-pointer rounded-full px-3 py-1 text-xs font-semibold transition-colors ${
                  historyFilter === k
                    ? "bg-zinc-900 text-white"
                    : "bg-zinc-100 text-zinc-600 hover:bg-zinc-200"
                }`}
              >
                {lbl}
              </button>
            ))}
          </div>
        </div>

        <div className="flex-1 divide-y divide-zinc-100 overflow-y-auto max-h-[640px]">
          {filteredHistory.length === 0 ? (
            <div className="p-10 text-center text-xs text-zinc-500">
              لا توجد طلبات في هذا التبويب حتى الآن.
            </div>
          ) : (
            filteredHistory.map((item) => {
              const st = item.status || "pending";
              const stMeta = STATUS_BADGE[st] ?? STATUS_BADGE.pending;
              const typeMeta = STAFF_EXCEPTION_META[item.type as StaffExceptionType];
              const isItemLeave = isLeaveExceptionType(item.type);
              return (
                <article key={item.id} className="space-y-2 p-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="rounded-md border border-zinc-200 bg-zinc-50 px-2 py-0.5 text-xs font-bold text-zinc-800">
                        {typeMeta ? typeMeta.ar : item.type}
                      </span>
                      <span className="font-code text-[11px] font-semibold text-zinc-500" dir="ltr">
                        {isItemLeave && item.endDate && item.endDate !== item.exceptionDate
                          ? `${item.exceptionDate} → ${item.endDate} (${item.leaveDays ?? 1}d)`
                          : isItemLeave
                            ? `${item.exceptionDate || "—"} (${item.leaveDays ?? 1}d)`
                            : item.type === "advance_request" && item.requestedAmount != null
                              ? `${item.exceptionDate || "—"} · EGP ${item.requestedAmount}`
                              : item.lateMinutes != null
                                ? `${item.exceptionDate || "—"} · ${item.lateMinutes}m`
                                : item.exceptionDate || "—"}
                      </span>
                    </div>
                    <span className={`rounded-full border px-2.5 py-0.5 text-[10px] font-bold ${stMeta.cls}`}>
                      {stMeta.label}
                    </span>
                  </div>

                  {item.reason && (
                    <p className="rounded-lg bg-zinc-50 px-3 py-2 text-xs leading-relaxed text-zinc-700" dir="auto">
                      {item.reason}
                    </p>
                  )}

                  {item.adminResponse && (
                    <div className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900" dir="auto">
                      <span className="font-bold">رد الإدارة/HR: </span>
                      {item.adminResponse}
                    </div>
                  )}
                </article>
              );
            })
          )}
        </div>
      </section>
    </div>
  );
}
