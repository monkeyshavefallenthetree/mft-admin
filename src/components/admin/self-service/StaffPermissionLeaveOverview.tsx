"use client";

import {
  leavePhaseLabelAr,
  remainingQuota,
  toArabicDigits,
  type CycleUsage,
  type LeaveAccrualResult,
  type Policy2026Config,
} from "@/lib/admin/hrPolicy2026";
import type {
  StaffExceptionRecord,
  StaffExceptionType,
  StaffReimbursementRecord,
} from "@/lib/admin/staffSelfServiceLogic";

function QuotaMeter({
  label,
  used,
  max,
  unit,
}: {
  label: string;
  used: number;
  max: number;
  unit?: string;
}) {
  const pct = max > 0 ? Math.min(100, (used / max) * 100) : 0;
  const barColor =
    pct >= 100
      ? "bg-red-600"
      : pct >= 75
        ? "bg-amber-500"
        : "bg-emerald-600";
  return (
    <div>
      <div className="mb-1 flex items-center justify-between text-xs">
        <span className="font-semibold text-zinc-700">{label}</span>
        <span className="font-code tabular-nums text-zinc-600">
          <strong className="text-zinc-900">{toArabicDigits(used)}</strong> / {toArabicDigits(max)}
          {unit ? ` ${unit}` : ""}
        </span>
      </div>
      <div className="h-2 overflow-hidden rounded-full bg-zinc-100">
        <div
          className={`h-full rounded-full ${barColor} transition-[width] duration-500`}
          style={{ width: `${pct}%` }}
        />
      </div>
    </div>
  );
}

export default function StaffPermissionLeaveOverview({
  cfg,
  cycleLabel,
  usage,
  leaveAccrual,
  exceptions,
  reimbursements,
  todayCairoYmd,
  onQuickSelectTab,
}: {
  cfg: Policy2026Config;
  cycleLabel: string;
  usage: CycleUsage;
  leaveAccrual: LeaveAccrualResult | null;
  exceptions: StaffExceptionRecord[];
  reimbursements: StaffReimbursementRecord[];
  todayCairoYmd: string;
  onQuickSelectTab?: (tab: "requests" | "mission" | "expenses", requestType?: StaffExceptionType) => void;
}) {
  const rem = remainingQuota(usage, cfg);
  const currentYm = todayCairoYmd.slice(0, 7);

  const pendingRequestsCount = exceptions.filter((e) => !e.status || e.status === "pending").length;
  const approvedMissionsMonthCount = exceptions.filter(
    (e) =>
      e.type === "external_mission" &&
      e.status === "approved" &&
      String(e.exceptionDate || "").slice(0, 7) === currentYm,
  ).length;
  const activeReimbCount = reimbursements.filter(
    (r) => r.stage === "pre_approval" || r.stage === "review" || r.stage === "pending_invoice",
  ).length;

  return (
    <div className="grid grid-cols-1 gap-4 lg:grid-cols-3" dir="rtl">
      {/* Card 1: Monthly Permission Quota */}
      <section className="ui-card flex flex-col justify-between p-4">
        <div>
          <div className="flex items-start justify-between gap-2">
            <div>
              <p className="text-[11px] font-bold uppercase tracking-wide text-indigo-600">
                HR-POL-2026 · الأذونات الشهرية
              </p>
              <h2 className="mt-0.5 text-sm font-bold text-zinc-900">رصيد الأذونات للدورة الحالية</h2>
            </div>
            <span className="rounded-full border border-indigo-200 bg-indigo-50 px-2.5 py-0.5 text-[11px] font-bold text-indigo-700">
              متبقي {toArabicDigits(rem.count)} إذن · {toArabicDigits(rem.minutes)} د
            </span>
          </div>
          <p className="mt-1 text-[11px] text-zinc-500" dir="ltr">
            Cycle: {cycleLabel}
          </p>

          <div className="mt-3 space-y-2.5">
            <QuotaMeter
              label="عدد الأذونات المستخدمة"
              used={usage.count}
              max={cfg.permissionMaxCount}
              unit="أذونات"
            />
            <QuotaMeter
              label="إجمالي الدقائق المستخدمة"
              used={usage.minutes}
              max={cfg.permissionMaxMinutes}
              unit="دقيقة"
            />
          </div>
        </div>

        <div className="mt-4 flex flex-wrap gap-2 border-t border-zinc-100 pt-3">
          <button
            type="button"
            onClick={() => onQuickSelectTab?.("requests", "advance_late")}
            className="flex-1 cursor-pointer rounded-xl border border-indigo-200 bg-indigo-50 px-2.5 py-1.5 text-[11px] font-bold text-indigo-800 transition-colors hover:bg-indigo-100"
          >
            ⏱️ طلب إذن تأخير
          </button>
          <button
            type="button"
            onClick={() => onQuickSelectTab?.("requests", "early_permission")}
            className="flex-1 cursor-pointer rounded-xl border border-violet-200 bg-violet-50 px-2.5 py-1.5 text-[11px] font-bold text-violet-800 transition-colors hover:bg-violet-100"
          >
            🚪 إذن انصراف مبكر
          </button>
        </div>
      </section>

      {/* Card 2: Annual Leave Balance */}
      <section className="ui-card flex flex-col justify-between p-4">
        <div>
          <div className="flex items-start justify-between gap-2">
            <div>
              <p className="text-[11px] font-bold uppercase tracking-wide text-emerald-700">
                الإجازات السنوية والطارئة
              </p>
              <h2 className="mt-0.5 text-sm font-bold text-zinc-900">رصيد الإجازات المتاح</h2>
            </div>
            {leaveAccrual && (
              <span className="rounded-full border border-emerald-200 bg-emerald-50 px-2.5 py-0.5 text-[11px] font-bold text-emerald-800">
                {leavePhaseLabelAr(leaveAccrual)}
              </span>
            )}
          </div>

          {leaveAccrual ? (
            <div className="mt-3 space-y-2">
              <div className="flex items-baseline gap-2">
                <span className="font-code text-3xl font-extrabold text-emerald-700 tabular-nums">
                  {toArabicDigits(leaveAccrual.requestableDays)}
                </span>
                <span className="text-xs font-semibold text-zinc-600">يوم قابل للطلب الآن</span>
              </div>
              <div className="grid grid-cols-3 gap-2 rounded-xl border border-zinc-100 bg-zinc-50 p-2 text-center text-[11px]">
                <div>
                  <p className="text-zinc-500">المستحق</p>
                  <p className="font-bold text-zinc-900">{toArabicDigits(leaveAccrual.accruedDays)} ي</p>
                </div>
                <div>
                  <p className="text-zinc-500">المُرحّل</p>
                  <p className="font-bold text-zinc-900">+{toArabicDigits(leaveAccrual.totalCarryOverDays)} ي</p>
                </div>
                <div>
                  <p className="text-zinc-500">المستخدم</p>
                  <p className="font-bold text-zinc-900">{toArabicDigits(leaveAccrual.usedDays)} ي</p>
                </div>
              </div>
            </div>
          ) : (
            <div className="mt-3 rounded-xl border border-amber-200 bg-amber-50/70 p-3 text-xs leading-relaxed text-amber-900">
              <p className="font-bold">لم يتم ربط تاريخ التعيين في ملف الموظف بعد</p>
              <p className="mt-1 text-[11px] text-amber-800">
                يمكنك تقديم طلب الإجازة السنوية أو بدون مرتب أو المرضية الآن وسيتم مراجعته مباشرة من الـ HR والإدارة العليا.
              </p>
            </div>
          )}
        </div>

        <div className="mt-4 flex flex-wrap gap-2 border-t border-zinc-100 pt-3">
          <button
            type="button"
            onClick={() => onQuickSelectTab?.("requests", "annual_leave")}
            className="flex-1 cursor-pointer rounded-xl border border-emerald-200 bg-emerald-50 px-2.5 py-1.5 text-[11px] font-bold text-emerald-800 transition-colors hover:bg-emerald-100"
          >
            🏖️ طلب إجازة سنوية
          </button>
          <button
            type="button"
            onClick={() => onQuickSelectTab?.("requests", "unpaid_leave")}
            className="flex-1 cursor-pointer rounded-xl border border-zinc-200 bg-zinc-50 px-2.5 py-1.5 text-[11px] font-bold text-zinc-700 transition-colors hover:bg-zinc-100"
          >
            📅 إجازة بدون مرتب
          </button>
        </div>
      </section>

      {/* Card 3: Requests, Missions & Reimbursements Overview */}
      <section className="ui-card flex flex-col justify-between p-4">
        <div>
          <p className="text-[11px] font-bold uppercase tracking-wide text-red-600">
            متابعة سريعة · Quick Status
          </p>
          <h2 className="mt-0.5 text-sm font-bold text-zinc-900">ملخص طلباتك ومأمورياتك</h2>

          <div className="mt-3 grid grid-cols-3 gap-2">
            <div className="rounded-xl border border-amber-200 bg-amber-50/60 p-2.5 text-center">
              <p className="text-[10px] font-semibold text-amber-800">طلبات معلقة</p>
              <p className="mt-1 font-code text-xl font-extrabold text-amber-700 tabular-nums">
                {toArabicDigits(pendingRequestsCount)}
              </p>
            </div>
            <div className="rounded-xl border border-purple-200 bg-purple-50/60 p-2.5 text-center">
              <p className="text-[10px] font-semibold text-purple-800">مأموريات الشهر</p>
              <p className="mt-1 font-code text-xl font-extrabold text-purple-700 tabular-nums">
                {toArabicDigits(approvedMissionsMonthCount)}
              </p>
            </div>
            <div className="rounded-xl border border-sky-200 bg-sky-50/60 p-2.5 text-center">
              <p className="text-[10px] font-semibold text-sky-800">مطالبات نشطة</p>
              <p className="mt-1 font-code text-xl font-extrabold text-sky-700 tabular-nums">
                {toArabicDigits(activeReimbCount)}
              </p>
            </div>
          </div>
        </div>

        <div className="mt-4 flex flex-wrap gap-2 border-t border-zinc-100 pt-3">
          <button
            type="button"
            onClick={() => onQuickSelectTab?.("mission")}
            className="flex-1 cursor-pointer rounded-xl border border-purple-200 bg-purple-50 px-2.5 py-1.5 text-[11px] font-bold text-purple-800 transition-colors hover:bg-purple-100"
          >
            🚗 مأمورية خارجية
          </button>
          <button
            type="button"
            onClick={() => onQuickSelectTab?.("expenses")}
            className="flex-1 cursor-pointer rounded-xl border border-red-200 bg-red-50 px-2.5 py-1.5 text-[11px] font-bold text-red-700 transition-colors hover:bg-red-100"
          >
            🧾 مصروفات ومواصلات
          </button>
        </div>
      </section>
    </div>
  );
}
